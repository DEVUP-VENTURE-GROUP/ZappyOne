# Character and hero asset manifest

This covers every character asset in the repository and the hero art the
customer app uses. The source folder is `assets/web/characters/` at the repo
root. App copies live in `mobile/apps/customer/assets/`.

The mapping from section or service to asset is in
`apps/customer/src/features/sections/characters.ts`.

## 1. Source characters (`assets/web/characters/`)

### Stills (WebP)

All ten stills share the same format:

- 480×480 pixels, lossy WebP, yuv420p.
- **No alpha channel.** Each subject sits on a flat white background.
- Static: one frame each.

| File | Size | Subject | Category | Used in app |
| --- | --- | --- | --- | --- |
| `car.webp` | 7.7 KB | Blue cartoon car, no person | Wash | No |
| `cars.webp` | 10.9 KB | Mechanic in overalls with a wrench and cloth | Vehicle repair | No (its clip is used) |
| `home.webp` | 10.3 KB | Technician with a blue toolbox and tool belt | Home and appliance repair | No (its clip is used) |
| `phones.webp` | 8.7 KB | Phone technician with a screwdriver | Mobile repair | No (its clip is used) |
| `laptops.webp` | 12.8 KB | Laptop technician | Laptop repair | No (its clip is used) |
| `more.webp` | 8.3 KB | ZappyOne blue mascot holding a gift box | Brand / Home | No (its clip is used) |
| `elders.webp` | 9.3 KB | Nurse / carer | Elder care | No: there is no such section |
| `events.webp` | 14.6 KB | Event planner | Events | No: there is no such section |
| `pets.webp` | 9.6 KB | Pet groomer | Pet care | No: Pets is not one of the six tabs |
| `helper.webp` | 7.7 KB | Security guard / helper | Helping | No: there is no such section |

**Defect:** none of the stills has alpha. Putting them on a coloured hero forces
a white plate. That plate was the repeated "white circle" in the first
redesign. All ten stills were removed from the app.

### Clips (MP4)

All eight clips share the same format:

- 400×712 pixels, H.264, 24 fps, 10.0 s.
- **AAC audio track.**
- Grey studio background, no alpha.

| File | Size | Subject | Loop quality | Defects | Used |
| --- | --- | --- | --- | --- | --- |
| `more.mp4` | 286 KB | Mascot opens a gift box, sparkles | Not seamless (the last frame ≠ the first) | ✦ watermark, audio | **Yes**, as `mascot` (0–4 s) |
| `home.mp4` | 268 KB | Technician lifts his toolbox | Not seamless | ✦ watermark, audio; **a second toolbox appears from about 6 s** | **Yes**, as `technician` (0–4.5 s only, single toolbox; checked frame by frame) |
| `phones.mp4` | 236 KB | Phone repair with a screwdriver | Not seamless | ✦ watermark, audio | **Yes**, as `phoneTech` (0–4 s) |
| `laptops.mp4` | 242 KB | Laptop repair | Not seamless | ✦ watermark, audio | **Yes**, as `laptopTech` (0–4 s) |
| `cars.mp4` | 287 KB | Mechanic with a wrench and cloth | Not seamless | ✦ watermark, audio | **Yes**, as `mechanic` (0–4 s) |
| `elders.mp4` | 279 KB | Nurse | Not seamless | ✦ watermark, audio | No: unrelated to the six sections |
| `events.mp4` | 305 KB | Event planner | Not seamless | ✦ watermark, audio | No: unrelated |
| `pets.mp4` | 353 KB | Pet groomer | Not seamless | ✦ watermark, audio | No: unrelated |

`helper` has a still but no clip.

Every clip carries a small ✦ generator mark at about (335, 644).

## 2. Motion assets built for the app (`apps/customer/assets/characters/motion/`)

### How they were made

Each clip was made from its MP4 in these steps:

1. **Trim** to a clean stretch, using the ranges in the table above.
2. **Remove the corner mark** with `delogo=x=319:y=628:w=34:h=34`. Checked on a zoomed frame.
3. **Drop the audio.** The app has no sound path for these clips.
4. **Resample** to 12 fps and scale to 300 px wide (300×534).
5. **Make the loop seamless** by playing the segment forwards, then backwards (ping-pong), so there is no jump at the loop point.
6. **Encode** as animated WebP: `img2webp -lossy -q 60 -d 83`.
7. **Make a poster** from the first frame with `cwebp`. It shows instantly and is the fallback.

| Asset | Frames | Size | Poster | Shown where |
| --- | --- | --- | --- | --- |
| `mascot.webp` | 94 | 437 KB | `mascot-poster.webp`, 8.7 KB | Home hero |
| `technician.webp` | 106 | 527 KB | `technician-poster.webp`, 9.9 KB | Repair hero; Home rail "Repair"; sheets for appliance repair and install, RO, carpentry, locks |
| `phone-tech.webp` | 94 | 343 KB | `phone-tech-poster.webp`, 9.1 KB | Mobile repair sheet |
| `laptop-tech.webp` | 94 | 462 KB | `laptop-tech-poster.webp`, 12.1 KB | Laptop repair sheet |
| `mechanic.webp` | 94 | 662 KB | `mechanic-poster.webp`, 11.0 KB | Sheets for 2- and 4-wheeler, roadside help, vehicle pickup |

The motion set totals about 2.4 MB, bundled.

**Transparency:** none. The grey studio background is kept and framed as a
deliberate panel:

- On Home, a rounded panel inside the hero card.
- On Repair, a blueprint sheet with orange corner marks.

The background is not keyed out, so there are no halos and no fake cut-out.

## 3. Hero photographs

| Asset | Source | Size | Used |
| --- | --- | --- | --- |
| `apps/customer/assets/sections/car-wash.webp` | `assets/web/hero/car-wash.webp`, resized to 900 px | 102 KB | Wash hero (Car), Home rail "Wash", car detailing sheet |
| `apps/customer/assets/sections/bike-workshop.webp` | `assets/web/hero/two-wheeler.webp`, resized to 900 px | 121 KB | Wash hero (Bike) |

Server photos, the existing licensed `/services/*.jpg` set loaded from the API
host, are used for:

- **Cleaning hero:** `daily_cleaning`, `bathroom_balcony`.
- **Beauty hero:**
  - Women: `salon_home`, `makeup_mehndi`, `massage_wellness`.
  - Men: `mens_grooming`, `massage_wellness`.
- **Home rail:** Cleaning and Beauty thumbnails.
- **Service cards:** every section.

**Stores** uses `StorefrontArt`, an SVG drawn in code.

## 4. What is not a character

- No emoji, placeholder figure or stock cut-out stands in for a character.
- **Cleaning** and **Beauty** have no character yet. Real service photos are used instead, and the gap is listed in [ASSET_CHECKLIST.md](ASSET_CHECKLIST.md).
- No character is reused across unrelated categories:
  - the technician appears only for home and appliance repair
  - the mechanic only for vehicles
  - the mascot only on Home, as the brand
