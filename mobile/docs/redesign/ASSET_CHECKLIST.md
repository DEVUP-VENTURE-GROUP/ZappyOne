# Character asset production checklist

This is what the customer app still needs from design.

Today the app has five animated characters, all made from the existing clips:
mascot, technician, phone technician, laptop technician and mechanic. See
[ASSET_MANIFEST.md](ASSET_MANIFEST.md).

Where no character exists for a job, the app shows a real service photo. Nothing
stands in for a character it isn't.

## 1. Characters to produce

| # | Character | Where it goes | Shown there today |
| --- | --- | --- | --- |
| 1 | Home-cleaning professional (uniform, mop or spray bottle) | Cleaning hero; every cleaning service sheet; Home rail "Cleaning" | Photo window (daily cleaning + bathroom) |
| 2 | Car washer (pressure hose, microfibre) | Wash hero (Car); car detailing sheet | Car-wash photo |
| 3 | Bike washer or two-wheeler detailer | Wash hero (Bike) | Bike-workshop photo |
| 4 | Women's beauty expert (salon kit; beige, brown and gold palette) | Beauty hero (Women); salon and makeup sheets | Gold-edged photo fan |
| 5 | Men's grooming expert (barber, scissors and comb) | Beauty hero (Men); men's grooming sheet | Photo fan |
| 6 | Massage / wellness therapist | Massage & wellness sheet | Service photo |
| 7 | Painter | Painting sheet | Service photo |
| 8 | Pest-control technician | Pest control sheet | Service photo |
| 9 | Store owner / shopkeeper (optional) | Stores hero | SVG storefront |

The spec also names electrician, plumber and AC technician. They are **not
needed yet**, because those services are not in the live catalog. Make them
when the services launch.

## 2. Format (in order of preference)

1. **Rive (`.riv`)** with a state machine:
   - `idle`: breathing and a slight sway
   - blink every 3–6 s
   - `wave` on a tap trigger
   - an optional `celebrate` state for booking success

   Artboard 600×800, transparent. `rive-react-native` would be added then: one
   native dependency, needing a dev-client rebuild.
2. **Lottie (`.json`)** using vector shapes only (no embedded raster frames), under 150 KB. `lottie-react-native` 7.5 is already installed.
3. **Animated WebP with alpha** (RGBA):
   - 600×800, 12–15 fps, a seamless 3–5 s loop, under 600 KB
   - a first-frame poster PNG
   - no audio, no watermark

   This drops straight into the existing `CharacterClip` player (Skia).

**Do not send:**
- MP4 or GIF
- clips with generator watermarks
- stills on a white or grey background

## 3. Style

- Match the existing set: soft 3D cartoon, the same proportions and lighting as the technician.
- Uniforms in ZappyOne navy (#08265F) and blue (#0755D9), with orange (#FF8A00) only as an accent.
- No third-party logos. Nothing resembling another brand's uniforms or palette.
- Give each character a one-line description for its `accessibilityLabel`.

## 4. Re-exports of the existing five

Re-export mascot, technician, phone technician, laptop technician and mechanic
with **alpha**, as Rive or alpha WebP. That removes the grey panel so they can
stand directly on the coloured heroes. The source MP4s also need:

- the ✦ generator mark removed at the source
- `home.mp4` regenerated without the second toolbox, which appears from 6 s

## 5. Delivery

1. Put the file in `assets/web/characters/<name>.(riv|json|webp)`.
2. Copy it to `apps/customer/assets/characters/motion/` with its poster.
3. Add it to `CLIPS` and to `SERVICE_CLIP` and/or `SECTION_THUMB` in `apps/customer/src/features/sections/characters.ts`.
4. Swap it into that section's art in `SectionHeroArt.tsx`.
