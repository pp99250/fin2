# Stock Analyzer Cloudflare Version 3

This ZIP is packaged with all files at the root level. For Cloudflare Pages Direct Upload, `_worker.js` must sit beside `index.html`, not inside a nested folder.

## Files
- `index.html` - frontend
- `styles.css` - styling
- `script.js` - frontend logic
- `_worker.js` - Cloudflare Pages advanced-mode backend API
- `api-test.html` - simple diagnostic page

## After deployment
1. Open `/api/health`. It should return JSON with `ok: true`.
2. Open `/api-test.html` and click both buttons.
3. Then try the main page with `AAPL`.
