import argparse,hashlib,json,os,shutil,time
from pathlib import Path

def write(path,value):
    path=Path(path);tmp=path.with_suffix(path.suffix+'.tmp');tmp.write_text(json.dumps(value,ensure_ascii=False,indent=2),encoding='utf-8');tmp.replace(path)

def run(request,output,solver):
    req=json.loads(Path(request).read_text(encoding='utf-8-sig'));out=Path(output).resolve()
    out.mkdir(parents=True,exist_ok=False)
    os.environ['STRENGTH_DATA']=str(out/'data');os.environ['STRENGTH_CCX']=str(Path(solver).resolve());os.environ['STRENGTH_CPU_THREADS']='1'
    started=time.time()
    def status(stage,detail):
        write(out/'status.json',dict(stage=stage,detail=detail,updated=time.time()));print(detail,flush=True)
    try:
        source=Path(req['geometry']).resolve();sha=hashlib.sha256(source.read_bytes()).hexdigest()
        if sha!=req['geometry_sha256']:raise ValueError('Source geometry hash mismatch')
        shutil.copy2(source,out/('source'+source.suffix));write(out/'request.json',req)
        if req['analysis']!='solid_static':raise ValueError('Unsupported analysis')
        from strength.geometry import inspect_model
        from strength.solver import run_job
        from strength.schemas import LoadCase
        # The solver and report read every LoadCase field, so the request is completed with the schema defaults.
        case=LoadCase.model_validate(req['case']).model_dump()
        m=out/'data'/'models'/'source';m.mkdir(parents=True,exist_ok=True);shutil.copy2(source,m/('source'+source.suffix))
        write(m/'source.json',{'file':'source'+source.suffix,'units':req.get('units','mm')});status('inspecting','检查实体 CAD');inspect_model(m)
        job=out/'static';job.mkdir();write(job/'config.json',{'model_id':'source','geometry_sha256':sha,'case':case})
        summary=run_job(job);write(out/'summary.json',summary)
        write(out/'manifest.json',dict(schema_version=1,source_sha256=sha,analysis=req['analysis'],summary=summary,elapsed_s=time.time()-started,
            upstream_commit='08f0a654e8625199be14c45f2cb0b443b0774cb0',solver_sha256=hashlib.sha256(Path(solver).read_bytes()).hexdigest()))
        status('completed','计算与结果导出完成')
    except Exception as e:
        status('failed',str(e));raise

def main():
    a=argparse.ArgumentParser();sub=a.add_subparsers(dest='command',required=True)
    sub.add_parser('doctor');p=sub.add_parser('run');p.add_argument('request');p.add_argument('--output',required=True);p.add_argument('--solver',required=True)
    i=sub.add_parser('inspect');i.add_argument('geometry');i.add_argument('--output',required=True);i.add_argument('--units',default='mm')
    v=a.parse_args()
    if v.command=='doctor':
        import gmsh,numpy,scipy
        print(json.dumps({'ok':True,'version':'0.2.0','gmsh':gmsh.__version__,'analyses':['solid_static']}))
    elif v.command=='inspect':
        # Writes geometry.json (faces, components, named selections) and display.json (surface triangles tagged by face id).
        from strength.geometry import inspect_model
        source=Path(v.geometry).resolve();out=Path(v.output).resolve();out.mkdir(parents=True,exist_ok=True)
        shutil.copy2(source,out/('source'+source.suffix.lower()));write(out/'source.json',{'file':'source'+source.suffix.lower(),'units':v.units})
        inspect_model(out)
    else:run(v.request,v.output,v.solver)
if __name__=='__main__':main()
