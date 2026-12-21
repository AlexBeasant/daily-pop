# Daily Pop 🎈

One balloon a day. Everyone in the world gets the same one. Pump it as far as you dare, then bank. Pop it and you score nothing.

Play at https://playdailypop.com

- `index.html`: the whole game (one file).
- `server/worker.js`: the game server (Cloudflare Worker + D1). It holds each day's pop point, works out world stats and runs friends' leagues. Needs a D1 binding named `DB` and a secret variable named `SECRET`.
