import sys, os
out = sys.argv[1]
T = {
 "dark":  dict(bg1="#0d1117", bg2="#161b22", fg="#f0f6fc", sub="#8b949e", card="#161b22", stroke="#30363d", dot="#ffffff"),
 "light": dict(bg1="#ffffff", bg2="#f6f8fa", fg="#1f2328", sub="#59636e", card="#ffffff", stroke="#d0d7de", dot="#000000"),
}
P, A = "#F14E32", "#2ea043"
RM = "@media (prefers-reduced-motion: reduce){*{animation:none!important}}"
FONT = "system-ui,-apple-system,'Segoe UI',Roboto,sans-serif"
# git-branch style mark: two nodes on a trunk and a branch merging back
LOGO = "M20 8v48M20 24c0 12 24 8 24 20v12M20 8a6 6 0 1 0 .01 0M44 56a6 6 0 1 0 .01 0"

def banner(t):
    c = T[t]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 320" width="1280" height="320" role="img" aria-labelledby="t d">
<title id="t">GitDuppy</title><desc id="d">GitDuppy: self-hosted Git mirroring for GitHub, GitLab and any Git URL.</desc>
<defs>
<linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="{c['bg1']}"/><stop offset=".5" stop-color="{c['bg2']}"/><stop offset="1" stop-color="{c['bg1']}"/></linearGradient>
<filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="60"/></filter>
<pattern id="p" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.2" fill="{c['dot']}"/></pattern>
<clipPath id="c"><rect class="type" x="560" y="190" width="700" height="50"/></clipPath>
<clipPath id="r"><rect width="1280" height="320" rx="16"/></clipPath>
</defs>
<style>
.grad{{animation:shift 8s ease-in-out infinite alternate}}
@keyframes shift{{from{{transform:translateX(0)}}to{{transform:translateX(-640px)}}}}
.blob{{animation:drift 10s ease-in-out infinite alternate}}
.b2{{animation-duration:12s;animation-direction:alternate-reverse}}
.b3{{animation-duration:9s}}
@keyframes drift{{from{{transform:translate(0,0)}}to{{transform:translate(60px,-30px)}}}}
.mark{{stroke-dasharray:200;stroke-dashoffset:0;animation:draw 1.5s ease-out both}}
@keyframes draw{{from{{stroke-dashoffset:200}}to{{stroke-dashoffset:0}}}}
.fill{{animation:fade .6s ease-out 1.5s both}}
@keyframes fade{{from{{opacity:0}}to{{opacity:1}}}}
.name{{animation:up .6s ease-out .8s both}}
@keyframes up{{from{{opacity:0;transform:translateY(16px)}}to{{opacity:1;transform:translateY(0)}}}}
.type{{transform-origin:560px 0;animation:typing 2.2s steps(40,end) 1.4s both}}
@keyframes typing{{from{{transform:scaleX(0)}}to{{transform:scaleX(1)}}}}
.caret{{animation:fade .01s 3.6s both,blink 1s steps(1) 3.6s 6}}
@keyframes blink{{50%{{opacity:0}}}}
{RM}
</style>
<g clip-path="url(#r)">
<rect class="grad" width="1920" height="320" fill="url(#g)"/>
<g filter="url(#b)" opacity=".35">
<circle class="blob" cx="260" cy="80" r="140" fill="{P}"/>
<circle class="blob b2" cx="1050" cy="260" r="150" fill="{A}"/>
<circle class="blob b3" cx="700" cy="40" r="110" fill="{P}"/>
</g>
<rect width="1280" height="320" fill="url(#p)" opacity=".05"/>
</g>
<g transform="translate(400 96) scale(2)">
<path class="fill" d="{LOGO}" fill="none" stroke="{P}" stroke-opacity=".25" stroke-width="10" stroke-linecap="round"/>
<path class="mark" d="{LOGO}" fill="none" stroke="{P}" stroke-width="5" stroke-linecap="round"/>
<circle class="fill" cx="20" cy="14" r="6" fill="{P}"/><circle class="fill" cx="44" cy="62" r="6" fill="{A}"/>
</g>
<g font-family="{FONT}">
<text class="name" x="560" y="170" font-size="76" font-weight="700" fill="{c['fg']}">GitDuppy</text>
<g clip-path="url(#c)"><text x="560" y="226" font-size="28" fill="{c['sub']}">Mirror your Git repositories to a server you control.</text></g>
<rect class="caret" x="1250" y="202" width="3" height="30" fill="{P}"/>
</g>
</svg>'''

FEAT = [
 ("Scheduled mirroring", "Per-repo schedules, manual sync", "M8 20a12 12 0 1 0 24 0a12 12 0 1 0-24 0M20 12v8l6 4"),
 ("GitHub metadata", "Issues, PRs, releases, wikis", "M10 10h20v20H10zM14 16h12M14 22h8"),
 ("Repository browser", "Files, branches, commits, diffs", "M8 10h24v20H8zM8 16h24M13 22l3 3-3 3"),
 ("Accounts and access", "OAuth, API keys, admin roles", "M20 8a6 6 0 1 0 .01 0M8 32c2-8 22-8 24 0"),
 ("Operations", "Audit log, metrics, webhooks, backups", "M6 26l8-8 6 6 14-14M28 10h6v6"),
 ("Security defaults", "AES-256-GCM, CSRF, SSRF, rate limits", "M20 6l12 5v9c0 7-5 12-12 14C13 32 8 27 8 20v-9z"),
]
def features(t):
    c = T[t]; cards = []
    for i,(h,s,d) in enumerate(FEAT):
        x = 16 + (i%3)*416; y = 16 + (i//3)*152
        col = P if i%2==0 else A
        cards.append(f'''<g transform="translate({x} {y})"><rect width="400" height="136" rx="12" fill="{c['card']}" stroke="{c['stroke']}"/>
<g transform="translate(24 24)"><g class="ic" style="animation-delay:{i*0.6:.1f}s;transform-origin:20px 20px"><path d="{d}" fill="none" stroke="{col}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></g></g>
<text x="24" y="96" font-size="20" font-weight="600" fill="{c['fg']}">{h}</text><text x="24" y="120" font-size="15" fill="{c['sub']}">{s}</text></g>''')
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 320" width="1280" height="320" role="img" aria-labelledby="t">
<title id="t">GitDuppy features: {", ".join(f[0] for f in FEAT)}</title>
<style>.ic{{animation:pop 6s ease-in-out infinite}}
@keyframes pop{{0%,12%,100%{{transform:scale(1)}}6%{{transform:scale(1.15)}}}}
{RM}</style>
<g font-family="{FONT}">{"".join(cards)}</g></svg>'''

STEPS = [("Add a repository","GitHub, GitLab or any Git URL"),("Schedule","Sync on a schedule or on demand"),("Mirror","Git history plus GitHub metadata"),("Browse and serve","Web UI, REST API, backups")]
def how(t):
    c = T[t]; g=[]
    for i,(h,s) in enumerate(STEPS):
        x = 16 + i*320
        g.append(f'''<g transform="translate({x} 90)"><rect width="248" height="140" rx="12" fill="{c['card']}" stroke="{c['stroke']}"/>
<circle cx="36" cy="36" r="16" fill="{P if i%2==0 else A}"/><text x="36" y="42" font-size="16" font-weight="700" text-anchor="middle" fill="#0A0A0A">{i+1}</text>
<text x="24" y="88" font-size="19" font-weight="600" fill="{c['fg']}">{h}</text><text x="24" y="114" font-size="14" fill="{c['sub']}">{s}</text></g>''')
        if i<3:
            g.append(f'<path d="M{x+256} 160h56" stroke="{c["stroke"]}" stroke-width="3"/><path class="flow" d="M{x+256} 160h56" stroke="{P}" stroke-width="3" stroke-dasharray="8 12"/>')
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 320" width="1280" height="320" role="img" aria-labelledby="t">
<title id="t">How GitDuppy works: {" then ".join(s[0] for s in STEPS)}</title>
<style>.flow{{animation:dash 6s linear infinite}}
@keyframes dash{{from{{stroke-dashoffset:200}}to{{stroke-dashoffset:0}}}}
{RM}</style>
<g font-family="{FONT}">{"".join(g)}</g></svg>'''

for t in T:
    for name,fn in (("banner",banner),("features",features),("how-it-works",how)):
        open(os.path.join(out,f"{name}-{t}.svg"),"w",encoding="utf-8",newline="\n").write(fn(t)+"\n")
