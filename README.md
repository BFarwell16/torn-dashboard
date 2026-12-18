# Torn Log Dashboard

A browser dashboard for your [Torn](https://www.torn.com) account's logs, built on the
Torn API v2 (`/v2/user/log`). It runs entirely in your browser. There's no server,
so it can be hosted free on GitHub Pages.

## Log in

Log in with a Torn API key. The app calls `/v2/user/basic` once to show your player
name and ID. The key is saved only in your browser (localStorage) and is sent only to
`api.torn.com`. It is never stored in this repository.

A **Limited Access** key is enough to read logs.

## API rate limit

Torn may disable keys that make more than 60 requests per minute. This app:

- sends every request through one limiter, capped at **50 requests per rolling 60 seconds**
  with at least 1.25 s between requests;
- saves request times in the browser, so reloading or opening more tabs doesn't reset the
  count, and only one tab downloads at a time;
- pauses for 2 minutes if Torn ever answers "too many requests".

The limiter works per site. Don't run a download on the local copy and on the hosted
copy at the same time.

## How data is saved

- Logs are stored in the browser (IndexedDB), with a separate database for each Torn
  account. Each entry is stored under its Torn log ID, so duplicates are impossible.
- The first **Refresh** downloads your full history, 100 entries per request. You can
  stop and resume at any time. After that, **Refresh** fetches only new entries.
- **Account & data → Download backup file** saves everything to a `.json` file.
  **Restore from backup file** merges it back in. Use backups to keep a copy, or to move
  your data between browsers or between the local and hosted copies.

## Run locally

Requires [Node.js](https://nodejs.org).

```
node server.js
```

Then open http://127.0.0.1:8787.

## Host on GitHub Pages

1. Push this folder to a GitHub repository.
2. In the repository, open **Settings → Pages**. Under **Build and deployment**, choose
   **Deploy from a branch**, then branch `main`, folder `/ (root)`, and click **Save**.
3. After a minute the site is live at `https://<your-username>.github.io/<repo-name>/`.
