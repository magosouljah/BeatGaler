// Patch only the active Studio specimens, never the frozen upstream shader.
// The full-screen quad has no geometric edges for hardware MSAA to resolve.
// Instead, evaluate the original optics at four subpixel locations near
// the SDF rim. The four-pass render targets remain at the original 1x size.
type Shadow = {x:number;y:number;expand:number;factor:number};
export function buildStudioAA(source:string,mode:"opaque"|"glass"|"shadow",shadow?:Shadow):string|null {
  const entry=/\bvoid main\(\)\s*\{/;
  const output=/\bfragColor\s*=\s*outColor\s*;\s*\}\s*$/;
  const normal=/vec2 h = vec2\(max\(abs\(dFdx\(p\.x\)\), 0\.0001\), max\(abs\(dFdy\(p\.y\)\), 0\.0001\)\);/;
  const smooth=/outColor = mix\(outColor, texture\(u_bg, v_uv\), smoothstep\(-0\.001, 0\.001, merged\)\);/;
  const dispersion=/vec4 getTextureDispersion\(\s*sampler2D tex1,/;
  const call=/getTextureDispersion\(\s*u_bg,/;
  const start=source.search(entry), disp=source.search(dispersion);
  if(start<0||disp<0||!output.test(source)||!normal.test(source)||!smooth.test(source)||!call.test(source))return null;
  // The original getNormal uses derivatives of gl_FragCoord in a
  // non-uniform branch, where derivatives are undefined. At 1x the
  // derivative of a screen coordinate is exactly one physical pixel.
  const pre=source.slice(0,disp).replace(normal,"vec2 h = vec2(1.0);");
  const dispersionFn=source.slice(disp,start)
    .replace(dispersion,"vec4 getTextureDispersion(vec2 sampleUv, sampler2D tex1,")
    .replace(/\bv_uv\b/g,"sampleUv");
  const shadowCode=mode==="shadow"&&shadow?
    "float shadowDistance=mainSDF(p1,p2,samplePoint+vec2("+(-shadow.x).toFixed(8)+","+(-shadow.y).toFixed(8)+")*u_dpr);\n"+
    "float shadow=exp(-abs(shadowDistance)*u_resolution.y/"+Math.max(.001,shadow.expand).toFixed(8)+")*"+(.6*shadow.factor/100).toFixed(8)+";\n"+
    "float a=coverage+(1.0-coverage)*shadow;\n"+
    "return vec4(a>0.0?outColor.rgb*coverage/a:vec3(0.0),a);":
    mode==="opaque"?"return vec4(mix(texture(u_bg,sampleUv).rgb,outColor.rgb,coverage),1.0);":"return vec4(outColor.rgb,coverage);";
  const body=source.slice(start)
    .replace(smooth,"// Coverage is applied once, at the sample output.")
    .replace(call,"getTextureDispersion(sampleUv, u_bg,")
    .replace(/gl_FragCoord\.xy/g,"samplePoint")
    .replace(/\bv_uv\b/g,"sampleUv")
    .replace(entry,"vec4 studioSample(vec2 samplePoint) {\n  vec2 sampleUv=v_uv+(samplePoint-gl_FragCoord.xy)/u_resolution;")
    .replace(output,"float halfPixel=0.25/u_resolution.y;\n  float coverage=1.0-smoothstep(-halfPixel,halfPixel,merged);\n  "+shadowCode+"\n}");
  // Accumulate premultiplied samples to prevent bright/dark fringes when
  // the straight-alpha WebGL canvas is composed over the live gallery.
  return pre+dispersionFn+body+String.raw`
vec4 studioPremultiply(vec4 c) { return vec4(c.rgb*c.a,c.a); }
void main() {
  vec2 p1=(vec2(0.0)-u_resolution*0.5)/u_resolution.y;
  vec2 p2=(vec2(0.0)-u_mouseSpring)/u_resolution.y;
  float distancePx=mainSDF(p1,p2,gl_FragCoord.xy)*u_resolution.y;
  // Four rotated-grid samples, only within three physical pixels of the
  // boundary. Also smooth the interior glare/refraction, not just alpha.
  if (STEP==9 && abs(distancePx)<=3.0) {
    vec4 sum=studioPremultiply(studioSample(gl_FragCoord.xy+vec2(-0.375,-0.125)));
    sum+=studioPremultiply(studioSample(gl_FragCoord.xy+vec2(0.125,-0.375)));
    sum+=studioPremultiply(studioSample(gl_FragCoord.xy+vec2(0.375,0.125)));
    sum+=studioPremultiply(studioSample(gl_FragCoord.xy+vec2(-0.125,0.375)));
    sum*=0.25;
    fragColor=vec4(sum.a>0.00001?sum.rgb/sum.a:vec3(0.0),sum.a);
  } else {
    fragColor=studioSample(gl_FragCoord.xy);
  }
}
`;
}
