"""Fetch yesterday's finished balloon from the game server -> stats.json
The server only shows a day's result to someone who has played it, so a robot player banks after one pump,
once the day is over, and is then taken back out of the numbers."""
import json, os, sys, urllib.request, datetime
API = os.environ.get('API', 'https://dailypop-api.alexbeasant.workers.dev')
DEV = 'dailypopcliprobot0001'
LAUNCH = datetime.date(2026, 12, 21)

def post(path, date):
    req = urllib.request.Request(API + path, json.dumps({'date': date, 'dev': DEV}).encode(),
                                 {'content-type': 'application/json', 'user-agent': 'dailypop-clips'})
    return json.load(urllib.request.urlopen(req, timeout=30))

day = datetime.datetime.now(datetime.timezone.utc).date() - datetime.timedelta(days=1)  # only ever a finished day
date = day.isoformat()
r = post('/api/play', date)
if r['status'] == 'new': r = post('/api/pump', date)
if r['status'] == 'play': r = post('/api/bank', date)
w = r['world']; h = list(w['hist']); h[1] -= 1
n = w['players'] - 1
out = {'date': date, 'num': (day - LAUNCH).days + 1, 'popAt': r['popAt'], 'players': n, 'popped': w['popped'],
       'perfect': w['perfect'], 'best': w['best'] if n and w['best'] > 10 else 0, 'hist': h}
json.dump(out, open(sys.argv[1], 'w')); print(out)
