// Sweep a fine wire mesh around a trefoil, using a local frame along the curve.
(() => {
  const canvas = document.querySelector('canvas')
  const ctx = canvas.getContext('2d')
  const {sin,cos,hypot,PI} = Math, tau=2*PI
  let seed=327
  const random=()=> (seed=seed*16807%2147483647)/2147483647
  const path = t => [sin(t)+2*sin(2*t), cos(t)-2*cos(2*t), -1.32*sin(3*t)]
  function frame(t) {
    const p=path(t), [x,y,z]=path(t+.001).map((a,i)=>a-p[i])
    const r=hypot(x,y), d=hypot(x,y,z)
    return (a,size=1)=>{
      const s=.74*(1+.14*cos(3*t+.5)+.055*cos(5*a+3*t))*size
      const u=cos(a)*s, v=sin(a)*s
      return [p[0]-u*y/r-v*x*z/r/d,p[1]+u*x/r-v*y*z/r/d,p[2]+v*r/d]
    }
  }
  const rings=280, strands=92
  const mesh=Array.from({length:rings},(_,i)=>{
    const t=i*tau/rings, at=frame(t)
    return Array.from({length:strands},(_,j)=>at(j*tau/strands+t*2))
  })
  const dust=Array.from({length:4700},()=>frame(random()*tau)(random()*tau,1+random()**3*1.12))
  function draw(){
    seed=21
    const w=canvas.clientWidth,h=canvas.clientHeight,ratio=Math.min(devicePixelRatio*1.35,2.5)
    canvas.width=w*ratio;canvas.height=h*ratio
    ctx.scale(ratio,ratio)
    const scale=Math.min(w/8.32,h/7.7)
    function project([x,y,z]){
      const a=.43,b=-.32,c=.27
      const X=x*cos(a)-z*sin(a),Z=z*cos(a)+x*sin(a)
      const Y=y*cos(b)-Z*sin(b), depth=Z*cos(b)+y*sin(b)
      return [w*.5+(X*cos(c)-Y*sin(c))*scale*1.08,h*.49+(X*sin(c)+Y*cos(c))*scale*.94,depth]
    }
    const grid=mesh.map(r=>r.map(project))
    ctx.fillStyle='#3364ff'
    for(const p of dust){
      const [x,y]=project(p), s=(.3+random()*1.35)*scale/74
      ctx.globalAlpha=.22+random()*.56
      ctx.fillRect(x,y,s,s)
    }
    // Paint back to front so the foreground loops stay distinct.
    ctx.globalAlpha=1
    const faces=[]
    for(let i=0;i<rings;i++){
      const row=grid[i], next=grid[(i+1)%rings]
      for(let j=0;j<strands;j++){
        const k=(j+1)%strands
        const a=row[j],b=next[j],c=next[k],d=row[k]
        const u=b[0]-a[0],v=b[1]-a[1],x=d[0]-a[0],y=d[1]-a[1]
        const normal=u*y-v*x
        if(normal>0)continue
        const slope=-normal/Math.max(1,scale**2*.013)
        faces.push({a,b,c,d,z:(a[2]+c[2])/2, slope,i,j})
      }
    }
    faces.sort((a,b)=>a.z-b.z)
    for(const {a,b,c,d,z,slope,i,j} of faces){
      ctx.beginPath()
      ctx.moveTo(...a);ctx.lineTo(...b);ctx.lineTo(...c);ctx.lineTo(...d);ctx.closePath()
      ctx.fillStyle='rgba(232,242,255,.92)'
      ctx.fill()
      ctx.strokeStyle='rgba(26,86,255,.4)'
      ctx.lineWidth=.55
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(...a);ctx.lineTo(...b)
      ctx.lineWidth=j%4===0?1.18:.78
      ctx.strokeStyle='rgba(0,65,251,'+Math.max(.35,.8-slope*.22-z*.045)+')'
      ctx.stroke()
      if(!(i%2)){
        ctx.fillStyle='#094cff'
        ctx.fillRect(a[0]-.6,a[1]-.6,1.3,1.3)
      }
    }
  }
  new ResizeObserver(draw).observe(canvas)
})()
