import importlib.util,sys,json,base64,urllib.request,pathlib
sys.argv=["x"]
sp=importlib.util.spec_from_file_location("tw","node/crates/c0mpute-core/src/task_worker.py");tw=importlib.util.module_from_spec(sp);sp.loader.exec_module(tw)
g=lambda u:urllib.request.urlopen(u).read()
H="https://huggingface.co/csukuangfj/"
P=pathlib.Path("sw");P.mkdir(exist_ok=True)
(P/"model.onnx").write_bytes(g(H+"sherpa-onnx-pyannote-segmentation-3-0/resolve/main/model.onnx"))
names=[x["rfilename"] for x in json.loads(g("https://huggingface.co/api/models/csukuangfj/speaker-embedding-models"))["siblings"]]
wavs=[(n,g(H+"speaker-embedding-models/resolve/main/"+n)) for n in names if n.endswith(".wav")]
R="https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/"
for n in ["0-four-speakers-zh.wav","1-two-speakers-en.wav","2-two-speakers-en.wav","3-two-speakers-en.wav"]:
    try: wavs.append((n,g(R+n)))
    except Exception as e: print(n,e,file=sys.__stdout__)
for e in ["3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx","3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx","3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx","3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx"]:
    (P/"embedding.onnx").write_bytes(g(H+"speaker-embedding-models/resolve/main/"+e))
    for th in (.4,.5,.6,.7,.8,.9):
        tw.Diarize.APART=th
        d=tw.Diarize(str(P))
        out=[]
        for n,w in dict(wavs).items():
            try: out.append((n[:14],d.run({"audio":base64.b64encode(w).decode()})[0]["speakers"]))
            except Exception as x: out.append((n,str(x)[:50]))
        print(e[:45],th,out,file=sys.__stdout__,flush=True)
