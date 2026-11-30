//! A file's SHA-256, declared by its publisher in a way every holder of one
//! chunk can check (DIP-0036, striped sites).
//!
//! Labels name a file's SHA-256. A node holding a whole site puts each file
//! back together and hashes it. A striped site (over
//! [`super::site::STRIPE_ABOVE`]) is spread over many nodes a group of chunks
//! at a time, so no node has every chunk of a large file, and a hash the
//! publisher merely states cannot be trusted: a publisher with a labelled
//! file would state another one.
//!
//! So the publisher states the hash and the SHA-256 state after each chunk
//! but the last. SHA-256 reads its input 64 bytes at a time and a chunk is
//! [`FILE_CHUNK_BYTES`] (a multiple of 64), so chunk `i` takes the state
//! after chunk `i - 1` (the standard initial state for the first) to the
//! state after chunk `i`, and the last chunk, padded, to the hash. Each link
//! is checked by whoever holds that chunk ([`Declared::check`]). If every
//! link holds, the stated hash is the file's hash; a false one fails at
//! least one link, and that chunk is the proof anyone can check by fetching
//! one chunk.

use base64::Engine as _;
use sha2::digest::consts::U64;
use sha2::digest::generic_array::GenericArray;

use super::site::FILE_CHUNK_BYTES;

/// Largest file (in chunks) that states its hash: 64 GiB. The states of a
/// larger one would push its manifest part, which holds one file's whole
/// chunk list, past what one chunk fetch may return.
pub const MAX_DECLARED_CHUNKS: usize = super::site::PART_CHUNKS;

/// SHA-256's initial state.
const IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/// Feed whole 64-byte blocks into `state`. `data.len()` must be a multiple
/// of 64.
fn compress(state: &mut [u32; 8], data: &[u8]) {
    debug_assert!(data.len() % 64 == 0);
    let blocks: Vec<GenericArray<u8, U64>> = data
        .chunks_exact(64)
        .map(GenericArray::clone_from_slice)
        .collect();
    sha2::compress256(state, &blocks);
}

/// The hash of a message whose bytes before `tail` left SHA-256 in `state`,
/// `total` bytes long in all.
fn finish(mut state: [u32; 8], tail: &[u8], total: u64) -> [u8; 32] {
    let whole = tail.len() / 64 * 64;
    compress(&mut state, &tail[..whole]);
    let mut pad = Vec::with_capacity(128);
    pad.extend_from_slice(&tail[whole..]);
    pad.push(0x80);
    while pad.len() % 64 != 56 {
        pad.push(0);
    }
    pad.extend_from_slice(&total.wrapping_mul(8).to_be_bytes());
    compress(&mut state, &pad);
    state_bytes(&state)
}

fn state_bytes(s: &[u32; 8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    for (i, w) in s.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&w.to_be_bytes());
    }
    out
}

fn state_from(b: &[u8]) -> [u32; 8] {
    let mut s = [0u32; 8];
    for (i, w) in s.iter_mut().enumerate() {
        *w = u32::from_be_bytes(b[i * 4..i * 4 + 4].try_into().expect("4 bytes"));
    }
    s
}

/// Builds a file's declaration as its chunks are read, in order: every chunk
/// but the last is [`FILE_CHUNK_BYTES`] long.
pub struct Chain {
    state: [u32; 8],
    mids: Vec<u8>,
    total: u64,
    digest: Option<[u8; 32]>,
}

impl Default for Chain {
    fn default() -> Self {
        Self::new()
    }
}

impl Chain {
    pub fn new() -> Self {
        Self {
            state: IV,
            mids: Vec::new(),
            total: 0,
            digest: None,
        }
    }

    /// The next chunk of the file; `last` for the final one.
    pub fn push(&mut self, chunk: &[u8], last: bool) {
        self.total += chunk.len() as u64;
        if last {
            self.digest = Some(finish(self.state, chunk, self.total));
        } else {
            compress(&mut self.state, chunk);
            self.mids.extend_from_slice(&state_bytes(&self.state));
        }
    }

    /// `(sha256 hex, states base64)` for the manifest's `sha256` and
    /// `sha256_mid`: the states after every chunk but the last, none for a
    /// file of one chunk.
    pub fn declare(self) -> (String, Option<String>) {
        let digest = self
            .digest
            .unwrap_or_else(|| finish(self.state, &[], self.total));
        let mids = (!self.mids.is_empty())
            .then(|| base64::engine::general_purpose::STANDARD.encode(&self.mids));
        (hex::encode(digest), mids)
    }
}

/// A file's declared SHA-256 and the states after each of its chunks but
/// the last ([`super::site::FileEntry::declared`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Declared {
    pub sha256: [u8; 32],
    mids: Vec<[u32; 8]>,
}

impl Declared {
    /// From the manifest's fields, for a file of `chunks` chunks. `None`
    /// when they are malformed or do not fit the chunk count.
    pub fn parse(sha256: &str, mids: Option<&str>, chunks: usize) -> Option<Self> {
        if chunks == 0 {
            return None;
        }
        let digest: [u8; 32] = hex::decode(sha256).ok()?.try_into().ok()?;
        let raw = match mids {
            Some(m) => base64::engine::general_purpose::STANDARD.decode(m).ok()?,
            None => Vec::new(),
        };
        if raw.len() != 32 * (chunks - 1) {
            return None;
        }
        Some(Self {
            sha256: digest,
            mids: raw.chunks_exact(32).map(state_from).collect(),
        })
    }

    /// Whether chunk `i` (its bytes) of a file of `size` bytes agrees with
    /// the declaration: it takes the state before it to the state after it,
    /// or (the last chunk) to the declared hash.
    pub fn check(&self, i: usize, chunk: &[u8], size: u64) -> bool {
        let n = self.mids.len() + 1;
        if i >= n {
            return false;
        }
        let mut state = if i == 0 { IV } else { self.mids[i - 1] };
        if i + 1 < n {
            if chunk.len() != FILE_CHUNK_BYTES {
                return false;
            }
            compress(&mut state, chunk);
            state == self.mids[i]
        } else {
            finish(state, chunk, size) == self.sha256
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn declare(file: &[u8]) -> (String, Option<String>, usize) {
        let pieces: Vec<&[u8]> = if file.is_empty() {
            vec![&[][..]]
        } else {
            file.chunks(FILE_CHUNK_BYTES).collect()
        };
        let mut c = Chain::new();
        for (i, p) in pieces.iter().enumerate() {
            c.push(p, i + 1 == pieces.len());
        }
        let (h, m) = c.declare();
        (h, m, pieces.len())
    }

    fn file(len: usize, seed: u8) -> Vec<u8> {
        (0..len)
            .map(|i| (i as u32).wrapping_mul(2654435761).to_le_bytes()[0] ^ seed)
            .collect()
    }

    #[test]
    fn the_chain_ends_in_the_files_sha256_and_every_honest_link_holds() {
        for len in [
            0,
            1,
            55,
            56,
            63,
            64,
            65,
            1000,
            FILE_CHUNK_BYTES - 1,
            FILE_CHUNK_BYTES,
            FILE_CHUNK_BYTES + 1,
            3 * FILE_CHUNK_BYTES + 777,
        ] {
            let f = file(len, 7);
            let (h, m, n) = declare(&f);
            assert_eq!(h, hex::encode(Sha256::digest(&f)), "len {len}");
            assert_eq!(m.is_some(), n > 1, "len {len}");
            let d = Declared::parse(&h, m.as_deref(), n).expect("parses");
            let pieces: Vec<&[u8]> = if f.is_empty() {
                vec![&[][..]]
            } else {
                f.chunks(FILE_CHUNK_BYTES).collect()
            };
            for (i, p) in pieces.iter().enumerate() {
                assert!(d.check(i, p, len as u64), "len {len} chunk {i}");
            }
            // Past the end, or the wrong bytes: no.
            assert!(!d.check(n, pieces[0], len as u64));
            if len > 0 {
                let mut bad = pieces[n - 1].to_vec();
                bad[0] ^= 1;
                assert!(!d.check(n - 1, &bad, len as u64));
            }
        }
    }

    #[test]
    fn a_false_hash_fails_at_one_link_its_holder_can_point_to() {
        // The publisher has a labelled file and states the hash of another
        // one, keeping the honest states up to the last chunk: the link
        // into the last chunk is where it breaks.
        let real = file(3 * FILE_CHUNK_BYTES + 10, 1);
        let decoy = file(3 * FILE_CHUNK_BYTES + 10, 2);
        let (_, real_mids, n) = declare(&real);
        let (decoy_hash, _, _) = declare(&decoy);
        let lie = Declared::parse(&decoy_hash, real_mids.as_deref(), n).unwrap();
        let pieces: Vec<&[u8]> = real.chunks(FILE_CHUNK_BYTES).collect();
        let failing: Vec<usize> = (0..n)
            .filter(|&i| !lie.check(i, pieces[i], real.len() as u64))
            .collect();
        assert_eq!(failing, vec![n - 1]);
        // States of another file entirely: the first link already fails.
        let (_, decoy_mids, _) = declare(&decoy);
        let lie = Declared::parse(&decoy_hash, decoy_mids.as_deref(), n).unwrap();
        assert!(!lie.check(0, pieces[0], real.len() as u64));
        // Whatever the publisher states, some chunk of the real file fails.
        assert!((0..n).any(|i| !lie.check(i, pieces[i], real.len() as u64)));
    }

    #[test]
    fn malformed_declarations_are_none() {
        let (h, m, n) = declare(&file(2 * FILE_CHUNK_BYTES, 3));
        assert!(Declared::parse(&h, m.as_deref(), n).is_some());
        assert!(
            Declared::parse(&h, m.as_deref(), n + 1).is_none(),
            "state count must fit the chunks"
        );
        assert!(Declared::parse(&h, None, n).is_none());
        assert!(Declared::parse("zz", m.as_deref(), n).is_none());
        assert!(Declared::parse(&h[..62], m.as_deref(), n).is_none());
        assert!(Declared::parse(&h, Some("not base64!"), n).is_none());
        assert!(Declared::parse(&h, None, 0).is_none());
        // One chunk: no states.
        let (h1, m1, n1) = declare(b"hello");
        assert_eq!((m1.as_deref(), n1), (None, 1));
        assert!(Declared::parse(&h1, None, 1).is_some());
    }
}
