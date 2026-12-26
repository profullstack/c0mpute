import { readFileSync } from "fs"; import { createAkashNet } from "./apps/web/src/lib/gpu-cloud/akash-chain";
const t=readFileSync(process.env.HOME+"/.config/c0mpute/akash-wallet.env","utf8"); const m=/MNEMONIC="(.*)"/.exec(t)![1]!; const n=createAkashNet({mnemonic:m});
console.log("address matches key",(await n.address())===/ADDRESS=(\S+)/.exec(t)![1],"funds",await n.funds());
