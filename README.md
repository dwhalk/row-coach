# Row Coach

An audio coach and logger for a WaterRower S4, running as an installable web app in Chrome on Android.

- Reads the S4 over a USB OTG cable now, or over Bluetooth later (ComModule, PiRowFlo or an ESP32 bridge). You pick which in a dropdown; nothing else changes.
- Reads heart rate from a Bluetooth source, such as a Galaxy Watch running **Heart for Bluetooth** or a chest strap.
- Speaks cues: segment changes, target split and rate, nudges when you drift off target, countdowns and a summary at the end.
- Saves every session on the phone, and can push it to a private GitHub repo.
- Runs training plans from a JSON file that Claude can write for you.

## 1. Put it online (about 10 minutes)

1. Create a **public** repo on GitHub for the app code, for example `row-coach`. GitHub Pages on a free account needs a public repo.
2. Upload every file in this folder, keeping the `icons/` and `plans/` folders.
3. In the repo, open **Settings → Pages**, set **Source** to "Deploy from a branch", choose `main` and `/ (root)`, then click **Save**.
4. After about a minute, open `https://<your-username>.github.io/row-coach/` in Chrome on your phone.
5. In Chrome's menu (⋮), tap **Add to Home screen** (or **Install app**).

## 2. First test without the rower (about 5 minutes)

1. Choose **Simulator (10x speed)**, then tap **Connect rower**.
2. Choose **Quick test (3 min)**, then tap **Start**.
3. You should hear cues within a few seconds. The 3-minute workout finishes in about 20 seconds and appears under Sessions.

## 3. First test with the S4 (about 5 minutes)

You need a **Mini-USB to USB-C OTG cable**.

1. Plug the cable into the back of the S4 and into the phone.
2. Choose **S4 over USB cable**, tap **Connect rower**, and pick the device from Chrome's list.
3. Open **Debug log**. You should see `S4 handshake OK (_WR_)` and lines like `S4 raw: IDD055...`.
4. Row a few strokes. The metres and stroke rate should move.

If the distance doesn't move, or shows the wrong numbers, copy the first 40 lines of the debug log and give them to Claude.

## 4. GitHub sync (optional, about 10 minutes)

1. Create a second, **private** repo for your data, for example `rowing-data`.
2. Create a fine-grained token at **GitHub → Settings → Developer settings → Fine-grained tokens**:
   - Repository access: **Only select repositories**, then choose `rowing-data`.
   - Permissions: **Contents: Read and write**.
3. In the app, open **Settings** and fill in your GitHub username as the owner, `rowing-data` as the repo, `main` as the branch, and the token. Then tap **Save settings**.
4. Tap **Sync to GitHub**. Sessions appear in `sessions/` in the repo.

The token is stored only on your phone, in this app's storage. Because it can only reach the one data repo, it can't touch anything else in your account.

## Plans

The app loads a plan from GitHub (`plans/current.json` in your data repo), from a file, or from pasted JSON.

```json
{
  "name": "2k build - week 1",
  "workouts": [
    {
      "id": "w1-intervals",
      "name": "6 x 500 m",
      "segments": [
        { "label": "Warm up", "duration": 480, "rate": [18, 22] },
        { "repeat": 6, "segments": [
          { "label": "Interval", "distance": 500, "split": "2:00", "rate": [26, 28], "hr": 178 },
          { "label": "Rest", "duration": 90, "rest": true }
        ]},
        { "label": "Cool down", "duration": 300, "rest": true }
      ]
    }
  ]
}
```

Each segment can have:

| Field | Meaning |
| --- | --- |
| `duration` *or* `distance` | Seconds, or metres. One of the two is required. |
| `label` | Spoken name of the segment. |
| `split` | Target split per 500 m, as `"m:ss"`. |
| `splitTolerance` | Seconds off the target split before a nudge. The default comes from Settings (3). |
| `rate` | Target strokes per minute: `[min, max]`, or a single number (±1). |
| `hr` | Heart rate: a maximum (`165`), or `[min, max]`. |
| `rest` | `true` means no nudges or status cues, only the countdown. |
| `note` | Extra text read aloud at the start of the segment. |

`{ "repeat": n, "segments": [...] }` repeats a block. Non-rest segments are numbered automatically, as in "Interval 3 of 6".

### Asking Claude for a plan

Give Claude your recent session files, or the file from **Export all**, then ask something like:

> Here are my last two weeks of rowing sessions from my Row Coach app. Write next week's plan as JSON in the Row Coach plan format (segments with duration or distance, split as "m:ss", rate as [min, max], hr as a max or [min, max], repeat blocks allowed). My goal is a sub-7:30 2k by March.

Save the result as `plans/current.json` in your data repo, then tap **Load plan from GitHub** in the app.

## Weight and calories

Each time you open the app, it asks for your weight (kg or lb, prefilled with what you entered last time). Tap **change** under the Start button to fix it.

Calories count only while the boat is moving, using a weight-adjusted version of Concept2's formula:

```
kcal per hour = 4 x watts + 3.75 x weight in kg
```

For an 80 kg rower this is exactly Concept2's `4 x watts + 300`. Watts come from the rower; if it sends none, they're worked out from the split (`2.8 / (split / 500)^3`). The number is an estimate, like any rowing machine's.

## Session files

Each session is saved as `sessions/<date_time>.json`:

- **Summary:** `durationSec`, `distanceM`, `avgSplit`, `avgRate`, `avgWatts`, `avgHr`, `maxHr`, `weightKg`, `calories`, `strokes`, `completed`.
- **`segments`:** The same stats for each segment, including `calories`.
- **`samples`:** One row per second, with columns `t_s`, `distance_m`, `stroke_rate_spm`, `split_500m_s`, `watts`, `heart_rate_bpm`.

Watts over USB are read from the S4's own register (`088`) and haven't been checked against the S4 display yet.

## Files

| File | What it does |
| --- | --- |
| `index.html` | The page and its styles. |
| `app.js` | Connects the pieces: the buttons, recording, export and sync. |
| `sources.js` | Rower sources (S4 over USB, Bluetooth FTMS, simulator) and heart rate. |
| `parsers.js` | Parsers for the S4 serial lines, FTMS Rower Data and Heart Rate Measurement. |
| `engine.js` | The workout runner: segments, cues, nudges and stats. |
| `store.js` | IndexedDB sessions, plus settings and the plan in localStorage. |
| `sync.js` | GitHub contents API. |
| `sw.js` | Offline caching. |

## Notes

- Keep the app on screen while you row. It holds a screen wake lock so the phone doesn't sleep. If you switch to another app, Chrome may pause it.
- Your data stays on the phone unless you clear Chrome's data for this site. Sync to GitHub or use **Export all** to keep a backup.
- After you change the code, bump `VERSION` in `sw.js` so phones pick up the new files.
