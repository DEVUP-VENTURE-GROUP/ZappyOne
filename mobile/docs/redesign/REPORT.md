# Customer app: visual quality overhaul

**Scope:** `mobile/apps/customer` (Expo SDK 58, RN 0.88), plus one added export in
`mobile/packages/ui`. Backend code was read for integration and not changed.

**Verified on:** the iOS simulator (iPhone 17 Pro, debug build).

**Not done:**
- Android was not run (see [Limitations](#12-limitations)).
- Nothing is committed.

This builds on the first redesign: six tabs, section pages and the availability
states. The first redesign is summarised in the [appendix](#appendix-availability-and-catalog-coverage).

## 1. Summary

- **Real animated characters.** ZappyOne's own clips were cleaned and turned into seamless animated WebP:
  - the corner mark removed, the audio dropped
  - played forwards then backwards so the loop has no seam

  Skia plays them, with a poster frame underneath. Playback pauses when the clip is off-screen, its tab is not focused, the app is in the background, a sheet covers it, or Reduce Motion is on.
- **No more white circle.** Each section has its own hero art:
  - **Home:** the mascot in a brand card.
  - **Cleaning:** an arched photo window.
  - **Wash:** a Car/Bike photo crossfade over a water edge.
  - **Repair:** the technician on a blueprint sheet.
  - **Beauty:** a gold-edged photo fan (Women/Men).
  - **Stores:** a storefront illustration.
- **Home section rail** (Cleaning, Wash, Repair, Stores, Beauty):
  - a sliding capsule and underline, positioned from measured layouts
  - remembers the last section and scrolls it into view
  - blocks double taps
  - screen readers hear `tablist`/`tab` roles
- **Custom bottom bar.** The same six tabs in the same order, with an animated capsule that follows the selected tab without jumping.
- **Stores is a real marketplace:**
  - only verified nearby stores, nearest first, with seeded `[DEMO]` stores removed
  - each store shows an open/closed pill, distance, and rating only when reviews exist
  - a cover photo, or a monogram fallback
- **Service cards:**
  - a one-line description from the catalog
  - a Popular badge from the catalog's `isPopular`
  - a branded fallback instead of grey
- **Distinct loading, empty and error states.** A failed request no longer looks like an empty section.
- **Performance fix.** The four section tabs stay mounted, and their background animations used to run forever. They now pause when hidden. Idle CPU on a clip-free tab dropped from about 35% to about 10% (see [Performance](#7-performance)).

## 2. Visual audit (before this round)

| Screen | Issue | Change | Files |
| --- | --- | --- | --- |
| Home, top | A pill switch (Book a service / Shop from Stores "New") sat above a bundled banner that repeated "Every Service. One Place." with a stock model | One brand hero card: copy, the animated mascot, two CTAs. The repeating bundled banners are filtered out of the carousel | `home/HomeHero.tsx`, `home/HomePage.tsx`, `home/HomeRails.tsx` |
| Home, sections | 2×2 cards, each with a character in a white circle. No Stores. No active state | Horizontal rail, five items, real counts ("3 open here"), animated capsule and underline, remembered selection | `home/SectionRail.tsx` |
| Section heroes | The same white circle stage on every section; static stills given a float. The mascot stood in for Cleaning; a toy car stood in for Wash | Distinct art per section (see the summary). Real clips only where a matching character exists, otherwise real photos | `sections/SectionHeroArt.tsx`, `CharacterClip.tsx`, `characters.ts` |
| Beauty | A single photo cropped into a circle | Gold-edged three-photo fan that changes with Women/Men | `sections/SectionHeroArt.tsx` |
| Bottom bar | The stock tab bar; the active state switched with no motion | Custom floating bar; the capsule slides to measured positions, the icon lifts, Liquid Glass on iOS 26 | `navigation/ZappyTabBar.tsx`, `app/(tabs)/_layout.tsx` |
| Stores | A list of grey placeholder squares, most rows `[DEMO]` seed stores, filter chips for demo-only services | Marketplace hero; cards with cover or monogram, open/closed, verified, distance; demo stores and their chips removed | `stores/StoresPage.tsx`, `stores/demoStores.ts` |
| Service cards | Name and price only; a grey box when a service has no photo | Tagline line, Popular badge, gradient and service-icon fallback | `sections/ServiceCard.tsx` |
| Loading / error | A spinner; a failed catalog request showed the "no services" empty copy | Skeleton cards shaped like real cards; separate failure states with Try again; "Couldn't check this address" line | `sections/SectionPage.tsx`, `useServiceAvailability.ts`, `stores/StoresPage.tsx` |
| Coming-soon sheet | A static character in a white circle | Panel with the matching animated character, or a real photo | `sections/ComingSoonSheet.tsx` |
| Hidden section tabs | Background loops kept running on tabs you can't see | Loops pause when the tab is unfocused or the hero is scrolled away, and resume where they stopped | `sections/HeroScene.tsx`, `SectionPage.tsx` |

## 3. Before and after

The folder is `~/zappy-artifacts/redesign-v2-2026-12-13/`.

**Comparison strips.** Each strip shows Home, Cleaning, Wash, Repair, Beauty and Stores, left to right.

| File | Shows |
| --- | --- |
| `before-six.png` | The first redesign, the starting point of this round |
| `after-six.png` | This round, with the API up |

**`screens/`, one capture per screen:**
- each tab
- `home-hero.png`
- `home-rail-restored.png`: the rail still on Repair after coming back
- `wash-bike.png`
- `beauty-men.png`
- `coming-soon-sheet.png`: Appliance installation, technician clip

**`states/`, captured with the API server stopped:**
- Home serving its cached screen
- Cleaning skeletons
- the Cleaning failure state with Try again
- the Stores failure state with Try again
- `states-overview.png`, all of the above side by side

**Motion:**
- `rail-capsule-frames.png`: frames 0.6 s apart while the rail capsule slides Cleaning → Wash → Repair.
- `rail-and-hero-motion.mp4`: a 600 px screen recording of that rail sequence.

## 4. What changed, by screen

**Home**
- **Header:** unchanged from the first redesign (logo, ETA pill, wallet, profile).
- **Hero card:** a navy to blue gradient with:
  - the eyebrow ZAPPYONE
  - "Every Service. / One Place.", with "One Place." in orange
  - the supporting line
  - the mascot clip in a rounded panel
  - **Book a service** (opens All services)
  - **Shop from stores** (opens the Stores tab)

  It is hidden when the address is outside every zone, where the existing "Not in your area" screen takes over.
- **Explore ZappyOne rail:**
  - Each item has a thumbnail and a caption, "N open here" or "Coming soon", counted from live serviceability. Stores says "Local shops".
  - With no catalog (still loading, or failed) the captions stay blank rather than claiming "Coming soon".
  - Tapping an item:
    1. slides the capsule (320 ms, ease-out)
    2. navigates 200 ms later
    3. ignores further taps until the screen is focused again
  - The selection survives returning to Home.
- **Everything else on Home** is unchanged and still from real data.

**Sections**
- The copy is exactly as specified. Car/Bike and Women/Men are kept.
- **Repair** uses orange as its accent on a teal blueprint. The accent appears only in small details.
- **Character clips** play only while the hero is on screen.

**Stores**
- **Hero:** location chip, eyebrow, "ZappyOne Marketplace.", subtitle, storefront illustration.
- **Filter chips:** built only from services that real stores offer.
- **Count line:** "2 verified stores within 15 km of Krishna Majestic, nearest first."
- **States:**
  - No location: Choose location.
  - Failure: "Couldn't load stores… a connection problem, not an empty marketplace", with Try again.
  - Empty: "Stores are expanding in your area.", with a Book a service CTA.
- `NearbyShopsPage`, the shared nearby-shops screen, also drops demo stores, and so does the Home "stores near you" rail.

**Not changed:** booking flows, auth, payments, API calls, routes for existing screens, and the hidden routes (Bookings, Profile, All services, Track).

## 5. Animation formats used

| What | Format | Player | Pauses when |
| --- | --- | --- | --- |
| Characters (5) | Animated WebP, 300×534, 12 fps, ping-pong loop, no audio, no alpha | Skia `useAnimatedImageValue` with a paused shared value; a poster `Image` underneath; an error boundary keeps the poster if decoding fails | Off-screen (scroll), tab unfocused, app inactive, a sheet or location picker open, Reduce Motion |
| Section backgrounds | SVG drawn in code (bubbles, water, gears, rings), one Reanimated clock per scene | Reanimated 4 | Tab unfocused, hero scrolled away, Reduce Motion (still frame) |
| Rail and tab capsules, icon lift, Car/Bike and Women/Men crossfades | Reanimated `withTiming` on measured layouts | Reanimated 4 | n/a (runs only on change) |
| Festive overlays | Lottie JSON (existing, unchanged) | lottie-react-native | unchanged |

**Not used, and why:**
- **Rive:** no `.riv` assets exist, and adding the package needs a native rebuild.
- **Video players:** expo-video and expo-av are not installed, and the MP4s have audio, a watermark and no alpha.
- **Lottie for characters:** no character Lottie files exist.
- **Haptics:** expo-haptics is not installed. The spec said not to add packages blindly, so the rail has no haptic.

**At most one character clip plays per screen.**

## 6. Asset inventory

The full inventory is in [ASSET_MANIFEST.md](ASSET_MANIFEST.md): every source still and clip, with size, transparency, loop quality, defects and use.

Summary:
- **Source stills:** 10, all without alpha. All were removed from the app.
- **Source clips:** 8. Five became motion assets; three are unrelated to the sections and unused.
- **Motion assets:** 5 clips and 5 posters, about 2.4 MB bundled.
- **Wash photos:** 2, 223 KB together.

## 7. Performance

All figures are from the iOS simulator, debug build, measured as the app process's CPU averaged over 8 s.

| Situation | Before the pause fix | After |
| --- | --- | --- |
| Stores tab (no art animating; four section tabs mounted) | 35.1% | **9.8%** |
| Home top, mascot clip playing | 35.1% | 11.1% |
| Home scrolled, mascot paused | 34.6% | 11.4% |
| Repair top, technician clip and gears | 35.7% | 27.9% |
| Repair scrolled, everything paused | 35.9% | 11.3% |
| Cleaning top, bubbles | n/a | 26.5% |

What the figures show:
- **The character clip is cheap.** Playing and paused measure the same, within 1 point.
- **The SVG section backgrounds are the expensive part.** They cost about 16 points while visible. They now cost nothing when not visible, which was the bug: every visited section kept animating in the background.
- **Memory:** about 0.9 GB resident in the debug simulator build. This is not representative of a release build on a device.
- **Not measured:** frame rate on a device and a release build. The next step would be the Android and iOS release profilers. If backgrounds still cost too much on low-end Android, draw the bubbles and rings with Skia (one canvas) instead of a separate animated SVG view for each element.

## 8. Files

All paths are under `mobile/apps/customer/` unless noted.

**New this round:**
- `src/features/sections/CharacterClip.tsx`, `SectionHeroArt.tsx`
- `src/features/home/HomeHero.tsx`, `SectionRail.tsx`
- `src/features/navigation/ZappyTabBar.tsx`
- `src/features/stores/StoresPage.tsx`, `demoStores.ts`
- `assets/characters/motion/`: 5 clips and 5 posters
- `assets/sections/`: `car-wash.webp`, `bike-workshop.webp`
- `mobile/docs/redesign/ASSET_MANIFEST.md`

**Changed this round:**
- `app/(tabs)/_layout.tsx` (custom tab bar, same six tabs and hidden routes)
- `app/(tabs)/stores.tsx` (renders `StoresPage`)
- `src/features/sections/`:
  - `characters.ts` (rewritten: clips, photos, per-service and per-rail art)
  - `SectionPage.tsx`, `HeroScene.tsx`, `ServiceCard.tsx`, `ComingSoonSheet.tsx`
  - `useServiceAvailability.ts` (`failed`, `areaFailed`)
  - `index.ts`
- `src/features/home/HomePage.tsx`, `HomeRails.tsx`
- `src/features/providers/NearbyShopsPage.tsx` (demo filter only)
- `mobile/tools/tests/sections.test.mjs` (demo-store test)
- `mobile/docs/redesign/REPORT.md`, `ASSET_CHECKLIST.md`

**Removed:**
- `src/features/sections/FloatingCharacter.tsx`, the float-a-still component.
- `src/features/home/HomeSections.tsx`.
- The six white-background stills in `assets/characters/`.

**From the first redesign, still uncommitted:**
- the section tab files
- `routes.ts`
- `HomeHeader.tsx`, `ComingSoonRow.tsx`, `NotInYourArea.tsx`
- `availability.ts`, `sectionCatalog.ts`, `useLaunchInterest.ts`
- `packages/ui/components/ZappyLogo.tsx` (exports `ZAPPY_MARK`)

`mobile/apps/servicepro/app.config.ts` was already modified before this work and is not part of it.

## 9. Tests and QA

**Automated:**
- `npx tsc --noEmit -p .` (customer app): passes.
- `node --experimental-strip-types --test tools/tests/sections.test.mjs tools/tests/launchPlace.test.mjs` (from `mobile/`): **17 of 17 pass**. They cover:
  - the five availability states
  - badges
  - section codes against the live catalog
  - hero copy
  - Car/Bike and Women/Men
  - groups and search
  - Notify Me key and price formatting
  - the `[DEMO]` store filter (new)

**iOS simulator.** I inspected screenshots of each of these:

| Area | Checked |
| --- | --- |
| Tabs | All six render in order; the bar capsule follows each selection |
| Home | Hero buttons styled and working; the mascot animates (successive frames differ) |
| Rail | Slides then navigates, verified frame by frame; the selection is restored on return |
| Wash and Beauty | Car/Bike crossfade; Women/Men photo fan |
| Coming-soon sheet | Shows the technician clip for Appliance installation |
| Stores | The two real stores with demo stores hidden, a monogram fallback for a cover that does not load, and only real filter chips |
| Section backgrounds | Bubbles move on Cleaning after the pause fix and resume after a tab switch (two frames 1.5 s apart differ) |
| API down | Home serves its cache; Cleaning shows skeletons, then its failure state; Stores shows its failure state |
| Clip trims | The corner-mark removal checked on a zoomed frame; the technician trim shows a single toolbox |

**Not checked on screen:**
- **Rail captions blank while the catalog is missing.** Changed after the API-down captures, which show "Coming soon" there. Type-checked only.
- **Android:** not built or run.
- **Signed-in flows:** sign-in sends a real SMS from the dev server, so it was not exercised.
- **VoiceOver:** checked through the accessibility tree, which `axe` reads (labels "Repair, tab, 4 of 6"; rail tab roles), not by listening.

## 10. Outstanding external asset requirements

The full list is in [ASSET_CHECKLIST.md](ASSET_CHECKLIST.md). In short:

- **Characters to make:**
  - cleaner
  - car washer
  - bike washer
  - women's beauty expert
  - men's grooming expert
  - massage therapist
  - painter
  - pest-control technician
  - store owner (optional)
- **Format:** Rive preferred. Otherwise vector Lottie, or alpha WebP.
- **Re-exports:** the existing five with alpha, and the source clips without the generator mark. `home.mp4` also needs to be regenerated without the second toolbox.
- **Electrician, plumber and AC technician:** only when those services exist in the catalog.

## 11. Remaining backend work (not done; contracts only)

1. **Demo flag on shops.** Add `isDemo` to `Shop`, set it in the seed scripts, and exclude it from `/api/shops/nearby` in production. The app currently drops stores whose names start with `[DEMO]`, the only marker available.
2. **Shop cover URLs.** `/api/shops/nearby` returns presigned S3 links that expire. A cached response then shows broken covers (the app falls back to a monogram). Return a stable CDN path, or sign at a longer TTL.
3. **Per-service availability alerts.** Notify the LaunchInterests whose `lines` include a line when that line gets its first live pro in their zone. Today only zone activation notifies.
4. **Interest management.** `GET /serviceability/notify/mine`, a `DELETE` per line, and storing the consent channel and time.
5. **Admin pause reason** on a vertical (optional).
6. **Shared `homepageContent.js`.** The `home-repairs` banner advertises AC, electrical and plumbing, which the catalog doesn't offer. The app filters it out. `local-every-service` duplicates the new hero and is also filtered.

## 12. Limitations

- **Android was not built or run.** About 5.6 GB of disk is free, and the last Gradle build ran out of space. Nothing here is iOS-only except the Liquid Glass bar, which falls back to the frosted bar. It still needs a run on a device.
- **Signed-in states were checked by code path only:** wallet chip, Notify Me success, Profile.
- **The characters keep their grey studio backgrounds**, framed as panels, until alpha versions exist.
- **No haptics** (package not installed).
- **No Rive** (no assets).
- **Three states were verified by unit tests, not on screen:** NOT_AVAILABLE_IN_AREA, TEMPORARILY_UNAVAILABLE and DISABLED_BY_ADMIN. The test address is inside a live zone.

---

## Appendix: availability and catalog coverage

This is unchanged from the first redesign.

**Availability.** `availabilityOf()` maps the live inputs to exactly one state:

| State | When |
| --- | --- |
| DISABLED_BY_ADMIN | A `/repair/...` flow that is not `live` in `/repair/verticals` |
| NOT_AVAILABLE_IN_AREA | Serviceability says `not_here` |
| COMING_SOON | Inside an area but the service has no live line here; or location unknown and `hasProviders` is false |
| TEMPORARILY_UNAVAILABLE | A live line while serviceability says `closed_now` |
| AVAILABLE | Otherwise |

- **Available:** the tap opens the service's existing route (its booking flow, unchanged). Checked: Repair → Mobile Phones → "Step 1 of 8, Which phone brand?".
- **Anything else:** the tap opens the **coming-soon sheet** ("Coming soon in your area / We're working to bring this service closer to you.").
- **Pros offline (TEMPORARILY_UNAVAILABLE):** the sheet offers **Book for later**, which continues into the same flow.

**Notify Me** (`useLaunchInterest`):
- Sends `POST /serviceability/notify` with `lineCode`, once per ~1 km cell per service.
- The phone remembers each request (AsyncStorage), so the button reads "You're on the list" or "Request saved" and is never sent twice.
- Guests are sent to sign-in first.
- The copy promises only what the server does:
  - **Outside every area:** "Notify me", then "When ZappyOne opens at this address, we'll send you a notification." This is true: zone activation pushes to everyone who asked from inside it.
  - **Inside an area without a pro for this service:** "Request this service", then "Requests from your area decide which pros we bring on next. There's no alert for a single service yet."
- No launch dates. No cancel button, because the server has no cancel.
- Two existing screens made the false promise and were corrected:
  - Home's "Coming to your area" row said "We will tell you when … opens near you".
  - NotInYourArea's in-area variant said "We will tell you the day the first one does".

### Catalog coverage

Only codes that exist in the live catalog are listed. A test checks every code
against the catalog.

- **Cleaning (10):**
  - daily_cleaning, bathroom_balcony, dish_kitchen
  - sofa_mattress, water_tank_care, pest_control
  - laundry_ironing, laundry_pickup, home_organising, plant_party
- **Wash:**
  - Car: car_detailing, four_wheeler, vehicle_pickup, roadside_help
  - Bike: two_wheeler, roadside_help
  - The catalog has no bike wash. The Bike view says so and lists no card for it.
- **Repair (10):**
  - mobile_repair, laptop_repair
  - appliance_repair, appliance_install, ro_service
  - carpentry, locks_mounting, painting
  - two_wheeler, four_wheeler
- **Beauty (4):**
  - Women: salon_home, makeup_mehndi, massage_wellness
  - Men: mens_grooming, massage_wellness
- **Not in a section** (reachable from Home and All services): pet services (7), helping (2), errands (document_delivery), household_help, local pros (4) and events.
- **Spec examples that are not in the catalog, so not shown:** marble polishing, floor scrubbing, electrician, plumber, AC service, TV repair, bike wash.
- The dedicated `app/repair/{car-wash,bike-wash,electrician,plumbing,ac-service,home-cleaning}` routes point at verticals that are not live. They are untouched and unlinked.

At Krishna Majestic, Hyderabad, the sections showed:

| Section | Bookable |
| --- | --- |
| Cleaning | 3 of 10 |
| Wash | 2 of 5 |
| Repair | 5 of 10 |
| Beauty | 0 of 4 (no beauty provider anywhere: `hasProviders` false) |

