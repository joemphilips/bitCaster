import math, subprocess
from pathlib import Path
OUT=Path(__file__).resolve().parent   # write next to this script, from any working directory
def P(cx,cy,r,a): t=math.radians(a); return (round(cx+r*math.cos(t),3), round(cy+r*math.sin(t),3))
def arc(cx,cy,r,a0,a1):
    x0,y0=P(cx,cy,r,a0); x1,y1=P(cx,cy,r,a1); sw=(a1-a0)%360
    return f"M{x0} {y0} A{r} {r} 0 {1 if sw>180 else 0} 1 {x1} {y1}"
BLUE="#2563eb"; ORANGE="#f7931a"; INK="#0f172a"; WHITE="#ffffff"; DARK="#0a0a0a"
def mark(b_color, big=BLUE, small=ORANGE, dx=0, dy=0):
    g=7
    return (f'<path d="{arc(50,50,41,-90+g,-90+230.4-g)}" fill="none" stroke="{big}" stroke-width="10"/>'
            f'<path d="{arc(50,50,41,-90+230.4+g,270-g)}" fill="none" stroke="{small}" stroke-width="10"/>'
            f'<g transform="translate({dx} {dy})"><path d="M38 24 V74" fill="none" stroke="{b_color}" stroke-width="9" stroke-linecap="round"/>'
            f'<circle cx="52" cy="60" r="13.5" fill="none" stroke="{b_color}" stroke-width="9"/></g>')
def svg(inner, vb="0 0 100 100"):
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb}">{inner}</svg>\n'
DX,DY=-1.75,1.25   # centre the b optically inside the ring
files={
 "mark-on-light.svg": svg(mark(INK,dx=DX,dy=DY)),
 "mark-on-dark.svg":  svg(mark(WHITE,dx=DX,dy=DY)),
}
# Avatar: full-bleed square, mark at 74% so a circle crop keeps a margin.
def avatar(bg, b, big=BLUE, small=ORANGE):
    return svg(f'<rect width="100" height="100" fill="{bg}"/><g transform="translate(13 13) scale(0.74)">{mark(b,big,small,DX,DY)}</g>')
files["avatar-dark.svg"]=avatar(DARK,WHITE)
files["avatar-light.svg"]=avatar(WHITE,INK)
files["avatar-blue.svg"]=avatar(BLUE,WHITE,big=WHITE,small=ORANGE)
for n,s in files.items(): (OUT/n).write_text(s)
for n in ["avatar-dark","avatar-light","avatar-blue"]:
    for px in (1024,512):
        subprocess.run(["rsvg-convert","-w",str(px),"-h",str(px),OUT/f"{n}.svg","-o",OUT/f"{n}-{px}.png"],check=True)
for n in ["mark-on-light","mark-on-dark"]:
    subprocess.run(["rsvg-convert","-w","1024","-h","1024",OUT/f"{n}.svg","-o",OUT/f"{n}-1024.png"],check=True)
print("ok")
