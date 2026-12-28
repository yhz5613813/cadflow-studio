import type { FaceMesh } from './changes';

// Binary silhouettes of the exact STEP tessellation. Project in model space, independent of the camera.
export function projections(meshes: FaceMesh[] | null) {
  if (!meshes?.length || meshes.reduce((n,m) => n+m.index.length,0) > 300000) return;
  const low = [Infinity,Infinity,Infinity], high = [-Infinity,-Infinity,-Infinity];
  for (const {positions:p} of meshes) for (let i=0;i<p.length;i++) {
    const d=i%3;
    low[d]=Math.min(low[d],p[i]); high[d]=Math.max(high[d],p[i]);
  }
  const size=144, canvas=document.createElement('canvas');
  canvas.width=canvas.height=size;
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  if (!ctx) return;
  return [[0,1],[0,2],[1,2]].map(([u,v]) => {
    ctx.clearRect(0,0,size,size);
    const scale=(size-12)/Math.max(high[u]-low[u],high[v]-low[v]);
    for (const {positions:p,index} of meshes) {
      const x=(i:number)=>size/2+(p[index[i]*3+u]-(low[u]+high[u])/2)*scale;
      const y=(i:number)=>size/2-(p[index[i]*3+v]-(low[v]+high[v])/2)*scale;
      ctx.beginPath();
      for (let i=0;i<index.length;i+=3) {
        // Keep one winding so overlapping projected faces cannot cancel.
        const ax=x(i), ay=y(i), bx=x(i+1), by=y(i+1), cx=x(i+2), cy=y(i+2);
        if ((bx-ax)*(cy-ay) <= (by-ay)*(cx-ax)) continue;
        ctx.moveTo(ax,ay); ctx.lineTo(bx,by); ctx.lineTo(cx,cy); ctx.closePath();
        if (i%3000===0) { ctx.fill(); ctx.beginPath(); }
      }
      ctx.fill();
    }
    const rgba=ctx.getImageData(0,0,size,size).data;
    return Uint8Array.from({length:size*size},(_,i)=>Number(rgba[4*i+3]>=128));
  });
}
