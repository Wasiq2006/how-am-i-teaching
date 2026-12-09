# How Am I Teaching

A Tampermonkey userscript and one-page installer for the **zabdesk TES**
teacher-evaluation flow at SZABIST Islamabad.

Rate a teacher once. The card marks all 18 answers, clicks **Next**, and opens
the next unrated teacher — until the list is done.

[Install the userscript](https://raw.githubusercontent.com/Wasiq2006/how-am-i-teaching/main/how-am-i-teaching.user.js) · [Install page](https://wasiq2006.github.io/how-am-i-teaching/)

![The rating card](preview-wasiq.svg)

## What it does

- Reads the four options on the real page and shows them in a popup.
- Fills all 18 answers for the rating you choose.
- Rates every item the same by default. An optional setting can rate eight
  "logistics" items one step lower (textbook, readings, Pakistani examples,
  punctuality, zabdesk, syllabus, real-world application, modern material).
- Clicks the per-teacher **Next** button and opens the next unrated teacher.
- Remembers teachers already rated and blocks rating them again. Use **reset
  history** only when you intend to rate a teacher again.
- Never fills the comments box and never clicks a final **Save and Submit**.

## Install

1. Add [Tampermonkey](https://www.tampermonkey.net/) to Chrome, Edge or Firefox.
2. Open the [install page](https://wasiq2006.github.io/how-am-i-teaching/) and press
   **Install How Am I Teaching**.
3. Log in to zabdesk, open **Student Data**, and click the bottom-right
   **How Am I Teaching** button.

Windows, Linux and macOS use the same page. Chrome, Edge and Firefox are
supported.

Chrome on Android cannot run this userscript because it does not support browser
extensions. On Android, switch to Firefox or Microsoft Edge and install
Tampermonkey in that browser. Non-Safari browsers on iPhone or iPad cannot run
the script; use Safari with the paid Tampermonkey app instead. The script has not
been tested on the live portal in iPhone Safari yet.

Chrome on Android has an optional manual bookmarklet: visit the install page,
copy its bookmarklet code, bookmark any page in Chrome, edit that bookmark, and
replace its URL with the copied code. To run it, type the bookmark name in
Chrome's address bar and tap the bookmark suggestion. Chrome cannot auto-run it
after a page reload, so activate it on each teacher-list or evaluation page.
This mode may be blocked by zabdesk's browser security policy.

## How to use it

The install page has the same guide behind a **picture guide** button.

**1. Open Student Data.** The bottom-right button counts the teachers still
waiting.

![Teacher list with the launcher](guide/1-list.jpg)

**2. Pick one rating.** Choose 1, 2, 3 or 4, or press the number key.

![The rating card](guide/2-card.jpg)

**3. Let it fill.** It answers all 18 questions and shows its progress.

![Progress while filling](guide/3-progress.jpg)

**4. It moves on by itself.** When every teacher is rated, it stops and says so.

![Finished list](guide/4-done.jpg)

Use **Skip teacher** for one you cannot rate, **Stop** to end the run, and
**reset history** between semesters.

## The rating

By default, every item gets the option you pick. If you enable the optional
downgrade for the eight logistics items, the four-point scale sends `1 Strongly
Agree` to `2 Agree`, and `2 Agree` to `3 Disagree`.

To enable the downgrade, open the script and change:

```js
const DOWNGRADE_SECONDARY = false;  // set to true to enable the downgrade
```

## Privacy

No account, no analytics, no server. Ratings and the list of teachers already
rated are stored in your own browser by Tampermonkey. Nothing is sent anywhere.

## Safety

- It does not click a global **Save and Submit**; if a page has one, it fills the
  form, outlines that button in orange, and stops.
- It does not touch comment boxes.
- It sets radio state directly instead of clicking every radio, so an
  AutoPostBack list cannot reload the form 18 times.

Use it at your own risk. You are responsible for the ratings you submit. This
project is not affiliated with zabdesk or SZABIST.

## Hosting the install page

The page is static. Put the repository contents on GitHub Pages, Netlify or any
static host, then share the page URL. Do not share a `file://` link: browsers
will not hand a local `.user.js` to Tampermonkey.

GitHub Pages: **Settings → Pages → Deploy from a branch → main / (root)**.

Updating the script later: replace `how-am-i-teaching.user.js` with the new build
and keep the same URL. Tampermonkey checks the URL it was installed from.

## Files

| File | Purpose |
|---|---|
| `index.html` | GitHub Pages install page |
| `how-am-i-teaching.user.js` | TES Tampermonkey userscript |
| `preview-wasiq.svg` and `guide/` | homepage preview and walkthrough images |
| `preview/index.html` | popup screenshot gallery |
| `eval-quickfill.user.js` | separate legacy course-evaluation script |
| `social-preview.jpg` | repository social preview (upload in repo settings) |

## Credit

Built by **Wasiq Mansoor** — [wasiqmansoor2006@gmail.com](mailto:wasiqmansoor2006@gmail.com).

© 2026 Wasiq Mansoor. Released under the MIT license; see [LICENSE](LICENSE).

## Additional script

`eval-quickfill.user.js` is the older, separate course-evaluation tool for the
`fallzabdesk` portal. It is not part of the TES teacher-list flow above.
