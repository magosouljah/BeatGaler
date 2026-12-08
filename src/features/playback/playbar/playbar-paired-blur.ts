// Pair adjacent taps using the LINEAR filtering of Studio's full-resolution
// RGBA16F framebuffer textures. This is the same discrete Gaussian kernel,
// not downsampling or a different blur. Preserve the original edge clamp.
// Each tap is evaluated symmetrically; the odd-radius tail is unpaired.
export function pairGaussianWeights(weights:readonly number[]){
  if(!weights.length)throw new Error("Empty Gaussian kernel");
  const taps:{offset:number;weight:number}[]=[];
  for(let i=1;i<weights.length;i+=2){
    const a=weights[i],b=weights[i+1]??0,w=a+b;
    if(w>0)taps.push({offset:i+b/w,weight:w});
  }
  return {center:weights[0],taps};
}

export function pairedGaussianShader(axis:"x"|"y",weights:readonly number[]):string{
  const {center,taps}=pairGaussianWeights(weights);
  const f=(n:number)=>n.toFixed(12);
  // Constants are specialized once per preset instead of dividing weights
  // or dynamically indexing a uniform array for every fragment.
  const lines=taps.map(({offset,weight},i)=>{
    const d=axis==="x"?`vec2(${f(offset)} * texel.x, 0.0)`:`vec2(0.0, ${f(offset)} * texel.y)`;
    return `  vec2 d${i} = ${d};
  color += (texture(u_prevPassTexture, v_uv + d${i}) + texture(u_prevPassTexture, v_uv - d${i})) * ${f(weight)};`;
  });
  return `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_prevPassTexture;
uniform vec2 u_resolution;
out vec4 fragColor;
void main() {
  vec2 texel = 1.0 / u_resolution;
  vec4 color = texture(u_prevPassTexture, v_uv) * ${f(center)};
${lines.join("\n")}
  fragColor = color;
}`;
}

// Half-resolution intermediate blur. The initial bilinear sample downsamples
// the full-resolution background (exact 2x2 average for even dimensions).
// The final optical shader samples the half-resolution result linearly.
export const downsampleShader = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_prevPassTexture;
out vec4 fragColor;
void main() { fragColor = texture(u_prevPassTexture, v_uv); }
`;

export function scaledGaussianWeights(radius:number,scale:number){
  const r=Math.max(0,Math.round(radius*scale));
  if(r===0)return [1];
  const sigma=Math.max(.001,radius*scale/3);
  const a=Array.from({length:r+1},(_,i)=>Math.exp(-.5*i*i/(sigma*sigma)));
  const sum=a.reduce((v,x,i)=>v+x*(i===0?1:2),0);
  return a.map(x=>x/sum);
}

