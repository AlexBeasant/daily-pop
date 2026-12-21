"""stats.json -> vertical clip. usage: render.py stats.json out.mp4"""
import asyncio, json, os, sys, datetime, subprocess, tempfile, threading, functools, http.server, wave
import numpy as np
from scipy.signal import butter, sosfilt
from playwright.async_api import async_playwright
HERE = os.path.dirname(os.path.abspath(__file__)); FPS = 30
S = json.load(open(sys.argv[1])); OUT = sys.argv[2]
N, players = S['popAt'], S['players']; best = (N-1)*10 + (N-1)**2//2

# --- timing: quick early pumps, slow and nervous at the end
last = min(3, N-2); tail = [.75, .95, 1.25][-last:]
early = N - 1 - last; span = min(7.5, max(1.2, early*.33))
w = np.linspace(.75, 1.35, max(1, early)); w = w/w.sum()*span
pumps = [1.6]
for g in list(w[:early]) + tail: pumps.append(pumps[-1] + max(.1, float(g)))
pop = pumps[-1]; card = pop + 1.9; end = card + 3.6; DUR = end + 2.6
assert len(pumps) == N

hooks = ["Shout <b>STOP</b> before it pops 🎈", "Yesterday's balloon. When would <b>YOU</b> stop?",
         "Everyone got this <b>exact</b> balloon yesterday 🎈", "How far would <b>you</b> push it? 😬"]
caps = {0.0: hooks[S['num'] % len(hooks)]}
if N >= 12: caps[pumps[int(N*.45)]] = "Every pump is worth <b>more</b>…"
if N >= 18: caps[pumps[int(N*.72)]] = "Still going? 😬"
if N >= 6: caps[pumps[-2]+.15] = "One more…? 😰"
caps[pop] = f"💥 It popped on pump <b>{N}</b>"

# --- facts: percentages only when there are enough players for them to mean something
def pct(x): return f"{round(100*x/players)}%"
rows = [(f"{N-1}", "the last safe pump"), (f"{best:,}", "the perfect score")]
if players >= 20:
    rows = [(pct(S['popped']), "of players popped it"),
            (f"{S['perfect']:,}", "banked on the very last safe pump" if S['perfect'] else "players got it perfect"),
            (f"{best:,}", "was the perfect score")]
elif S['perfect']: rows.append((str(S['perfect']), "player got it perfect" if S['perfect'] == 1 else "players got it perfect"))
title = f"Balloon #{S['num']}"
cardhtml = f'<div class="t">{title}</div>' + ''.join(f'<div class="r"><b>{a}</b><span>{b}</span></div>' for a, b in rows)
endhtml = '<div class="bal"></div><div class="q">Today\'s balloon<br>is <b>live</b></div><div class="url">playdailypop.com</div><div class="s">One go a day · free · no sign-up</div>'
FONT = ''.join(f"@font-face{{font-family:'Baloo 2';font-weight:{x};src:url(http://127.0.0.1:%PORT%/clips/fonts/baloo-2-latin-{x}-normal.woff2) format('woff2')}}" for x in (600, 700, 800))
CSS = """header,#badge,#hint,#intro,#result,#toast{display:none!important}#ui{padding-top:150px!important}
#cap{position:fixed;left:14px;right:14px;top:58px;z-index:50;text-align:center;font:800 30px/1.08 'Baloo 2',sans-serif;color:#fff;text-shadow:0 3px 0 #1a1033,0 -2px 0 #1a1033,2px 0 0 #1a1033,-2px 0 0 #1a1033,0 6px 18px rgba(0,0,0,.5)}
#cap b,.q b{color:#ffcc00}
.full{position:fixed;inset:0;z-index:60;display:none;flex-direction:column;align-items:center;justify-content:center;text-align:center;gap:14px;background:radial-gradient(circle at 50% 40%,#3a1f7a,#140a2b 75%);font-family:'Baloo 2',sans-serif;color:#fff;padding:24px 34px 70px}
.t{font-weight:800;font-size:34px;margin-bottom:6px}.r{width:100%;background:rgba(255,255,255,.09);border-radius:20px;padding:10px 14px 12px}
.r b{display:block;font-weight:800;font-size:50px;line-height:1;color:#ffcc00}.r span{font-weight:700;font-size:19px;line-height:1.15}
.q{font-weight:800;font-size:42px;line-height:1.02;text-shadow:0 4px 0 rgba(0,0,0,.35)}
.url{font-weight:800;font-size:30px;background:#ff6a1a;padding:8px 20px;border-radius:18px;box-shadow:0 6px 0 #b13f07}.s{font-weight:700;font-size:18px;opacity:.85}
.bal{width:120px;height:136px;border-radius:50% 50% 48% 48%/55% 55% 45% 45%;background:radial-gradient(circle at 35% 30%,#b9c4ff,#7a5cff 45%,#3b1fa8);box-shadow:0 0 40px rgba(122,92,255,.5)}"""

class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path.startswith('/game'):  # the real game page, cut off from the live server
            import re
            b = re.sub(r"const API_URL='[^']*'", "const API_URL=''", open(os.path.join(HERE, '..', 'index.html')).read(), count=1).encode()
            self.send_response(200); self.send_header('content-type', 'text/html; charset=utf-8'); self.end_headers(); self.wfile.write(b)
        else: super().do_GET()

async def film(dirn, port):
    async with async_playwright() as p:
        exe = os.environ.get('CHROME') or ('/usr/bin/google-chrome' if os.path.exists('/usr/bin/google-chrome') else None)
        b = await p.chromium.launch(executable_path=exe)
        ctx = await b.new_context(viewport={'width': 360, 'height': 640}, device_scale_factor=3, has_touch=True, is_mobile=True)
        pg = await ctx.new_page(); errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
        await pg.route(lambda u: '127.0.0.1' not in u, lambda r: r.fulfill(status=200, content_type='text/css', body=''))
        T0 = datetime.datetime(2026, 12, 22, 10); await pg.clock.install(time=T0)
        await pg.goto(f'http://127.0.0.1:{port}/game'); await pg.clock.run_for(1200)
        await pg.clock.pause_at(T0 + datetime.timedelta(seconds=20))
        await pg.evaluate("""([css,date,popAt,card,end])=>{window.showResult=()=>{};const look=makeBalloon('dailypop-'+VERSION+'-'+date);startPractice();
          B.popAt=popAt;B.color=look.color;B.name=look.name;setBC();setSub("Yesterday's balloon");
          const s=document.createElement('style');s.textContent=css;document.head.appendChild(s);
          const add=(id,cls,h)=>{const e=document.createElement('div');e.id=id;e.className=cls;e.innerHTML=h;document.body.appendChild(e)};
          add('cap','','');add('card','full',card);add('end','full',end);resize()}""", [FONT.replace('%PORT%', str(port)) + CSS, S['date'], N, cardhtml, endhtml])
        await pg.evaluate("Promise.all([600,700,800].map(w=>document.fonts.load(w+' 20px \"Baloo 2\"'))).then(()=>resize())"); await pg.clock.run_for(300)
        f_ = lambda t: round(t*FPS); pf = {f_(t) for t in pumps}; cf = {f_(t): h for t, h in caps.items()}; acc = 0.
        for f in range(f_(DUR)):
            if f in cf: await pg.evaluate("h=>{document.getElementById('cap').innerHTML=h}", cf[f])
            if f in pf: await pg.evaluate("{const v=rVel;pump();if(state==='play')rVel=v+(rVel-v)*.3}")  # gentler bounce: fast pumps would otherwise overshoot and shrink back
            if f == f_(card): await pg.evaluate("document.getElementById('card').style.display='flex'")
            if f == f_(end): await pg.evaluate("document.getElementById('card').style.display='none';document.getElementById('end').style.display='flex'")
            acc += 1000/FPS; st = int(acc); acc -= st; await pg.clock.run_for(st)
            await pg.screenshot(path=f'{dirn}/{f:05d}.jpg', type='jpeg', quality=92)
        got = await pg.evaluate('[state,k]'); await b.close()
        assert got[1] == N and got[0] != 'play', f'balloon did not pop where it should: {got}'
        assert not errs, errs

SR = 44100
def sound(path):
    out = np.zeros(int(SR*DUR)); rng = np.random.default_rng(S['num'] + 3)
    def add(s, t, g=1.):
        i = int(t*SR); j = min(len(out), i+len(s)); out[i:j] += s[:j-i]*g
    def env(n, a, d): t = np.arange(n)/SR; return np.minimum(1, t/a)*np.exp(-np.maximum(0, t-a)/d)
    bp = lambda lo, hi, x: sosfilt(butter(2, [lo, hi], btype='band', fs=SR, output='sos'), x)
    def air(k):
        n = int(.2*SR); x = rng.standard_normal(n); lo, hi = 350+k*14, 1300+k*28; q = np.linspace(0, 1, n)
        return (bp(lo, hi, x)*(1-q) + bp(hi*.8, min(hi*2.2, 9000), x)*q)*env(n, .012, .05)*1.6
    def creak(l):
        n = int(.42*SR); t = np.arange(n)/SR; f = 150+rng.random()*150+40*np.sin(2*np.pi*(18+rng.random()*12)*t)
        return bp(600, 1400, 2*((np.cumsum(f)/SR) % 1)-1)*env(n, .04, .12)*(.5+.8*l)
    def beat(): n = int(.16*SR); t = np.arange(n)/SR; return np.sin(2*np.pi*(62-40*t)*t)*env(n, .005, .05)
    def bang():
        n = int(.6*SR); t = np.arange(n)/SR
        return sosfilt(butter(2, 4500, fs=SR, output='sos'), rng.standard_normal(n))*env(n, .002, .09)*2.2 + np.sin(2*np.pi*np.cumsum(120*np.exp(-t*5)+38)/SR)*env(n, .003, .12)*1.6
    def chime(up=1.):
        n = int(.9*SR); t = np.arange(n)/SR; s = np.zeros(n)
        for fr, d in [(988, 0), (1319, .09), (1976, .18)]:
            i = int(d*SR); s[i:] += (2*np.abs(2*((t[:n-i]*fr*up) % 1)-1)-1)*env(n-i, .01, .25)*.35
        return s
    for i, t in enumerate(pumps[:-1]):
        add(air(i+1), t, .55+.25*min(1, i/26))
        if i > N*.6 and i % 2: add(creak(min(1, i/N)), t+.05, .55)
    t = pumps[max(0, N-1-last)]; gap = .62
    while t < pop-.2: add(beat(), t, .9); add(beat(), t+.16, .6); t += gap; gap = max(.38, gap*.94)
    add(bang(), pop); add(chime(.75), card, .6); add(chime(), end+.05, .8)
    out *= .89/np.abs(out).max(); pcm = (np.stack([out, out], 1)*32767).astype('<i2')
    with wave.open(path, 'wb') as f: f.setnchannels(2); f.setsampwidth(2); f.setframerate(SR); f.writeframes(pcm.tobytes())

with tempfile.TemporaryDirectory() as d:
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(H, directory=os.path.join(HERE, '..')))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    asyncio.run(film(d, srv.server_port)); sound(f'{d}/a.wav')
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-framerate', str(FPS), '-i', f'{d}/%05d.jpg', '-i', f'{d}/a.wav', '-c:v', 'libx264', '-crf', '19',
                    '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', OUT], check=True)
print('ok', OUT, round(DUR, 1), 's', {'pop': round(pop, 2), 'card': round(card, 2), 'end': round(end, 2)})
