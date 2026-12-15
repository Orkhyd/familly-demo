# Familly

A private, self-hosted home on the web for one family: the household shopping list, a shared calendar with everyone's birthdays, wishlists, outing ideas and family recipes. Live demo: https://familly-app-demo.orkhyd.com

## What it does

- **Shopping list**: anyone adds what's missing in a few taps from a catalogue sorted by recent use or A to Z. Buyers shop section by section along a saved route through their shop.
- **Calendar**: repeating events, dates to remember and birthdays with ages, plus a personal ICS feed for iPhone, Google or Outlook calendars.
- **Wishlists**: the surprise is enforced by the server. A list's owner never learns who is giving what.
- **Ideas box**: outing ideas with "J'en suis", date polls and planning.
- **Recipes**: servings scaling, notes and "Je l'ai faite".
- **Folders**: photos and PDFs attached to ideas and events.
- **Morning push notifications**: today's programme and upcoming birthdays.

The interface is in French. It is an installable PWA built for one hand on a phone.

## How the demo works

The real server code (`src/app.ts`) runs in your browser on SQLite WASM (sql.js), with a made-up family whose dates follow today's date. You are signed in as Léa. Sign out and back in as anyone else with the password `demo`. Nothing is sent anywhere, and your changes stay on this device. The Reset button in the banner restores the starting data.

File uploads, push notifications, sign-in links and the ICS feed need the real server, so the demo leaves them out.

## Stack

Bun and `bun:sqlite` in one process, with no framework. The frontend is vanilla HTML, CSS and JS with no build step and a strict CSP (no inline or third-party scripts). It uses FullCalendar, Web Push and pdf.js.

## Run locally

```
bun install
bun run demo:build     # static demo in dist-demo/
bun run demo           # sample data in data-dev/, prints sign-in links
bun run dev            # full server on data-dev/, http://localhost:3000
bun run verify         # tests and typecheck
```

## License

MIT, see `LICENSE`.
