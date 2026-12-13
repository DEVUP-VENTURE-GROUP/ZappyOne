/**
 * The art manifest: which real artwork stands for each section and service.
 * Inventory and provenance: docs/redesign/ASSET_MANIFEST.md.
 *
 *   CLIPS   ZappyOne's own animated characters (from assets/web/characters/*.mp4:
 *           trimmed to a clean stretch, played forwards then backwards so the
 *           loop has no seam, the generator's corner mark removed, sound
 *           dropped, saved as animated WebP), each with its first frame as a
 *           still poster.
 *   PHOTOS  real photographs for heroes where no fitting character exists.
 *
 * A character is only used for the job it shows. Where no character exists
 * yet (cleaners, washers, beauty experts), a real photo is used and the gap is
 * listed in ASSET_CHECKLIST.md. Nothing stands in for a character it isn't.
 */
import type { ImageSourcePropType } from 'react-native';
import type { SectionKey } from './sectionCatalog';

export const CLIPS = {
  mascot: { motion: require('../../../assets/characters/motion/mascot.webp'), poster: require('../../../assets/characters/motion/mascot-poster.webp'), who: 'The ZappyOne mascot opening a gift box' },
  technician: { motion: require('../../../assets/characters/motion/technician.webp'), poster: require('../../../assets/characters/motion/technician-poster.webp'), who: 'A ZappyOne technician with his toolbox' },
  phoneTech: { motion: require('../../../assets/characters/motion/phone-tech.webp'), poster: require('../../../assets/characters/motion/phone-tech-poster.webp'), who: 'A phone technician at work with a screwdriver' },
  laptopTech: { motion: require('../../../assets/characters/motion/laptop-tech.webp'), poster: require('../../../assets/characters/motion/laptop-tech-poster.webp'), who: 'A laptop technician repairing a laptop' },
  mechanic: { motion: require('../../../assets/characters/motion/mechanic.webp'), poster: require('../../../assets/characters/motion/mechanic-poster.webp'), who: 'A mechanic with a wrench and cloth' },
} satisfies Record<string, { motion: number; poster: ImageSourcePropType; who: string }>;

export type ClipKey = keyof typeof CLIPS;

export const PHOTOS = {
  carWash: require('../../../assets/sections/car-wash.webp'),
  bikeWorkshop: require('../../../assets/sections/bike-workshop.webp'),
} satisfies Record<string, ImageSourcePropType>;

/** Service code → the character that really does that job. */
export const SERVICE_CLIP: Partial<Record<string, ClipKey>> = {
  mobile_repair: 'phoneTech',
  laptop_repair: 'laptopTech',
  appliance_repair: 'technician',
  appliance_install: 'technician',
  ro_service: 'technician',
  carpentry: 'technician',
  locks_mounting: 'technician',
  two_wheeler: 'mechanic',
  four_wheeler: 'mechanic',
  roadside_help: 'mechanic',
  vehicle_pickup: 'mechanic',
};

/** Service code → a real photo that fits better than the stock tile (bundled). */
export const SERVICE_PHOTO: Partial<Record<string, ImageSourcePropType>> = {
  car_detailing: PHOTOS.carWash,
};

/** The section shortcut's small art on Home: a character where one fits, else the section's real hero photo or a service photo path. */
export const SECTION_THUMB: Record<SectionKey | 'stores', { clip?: ClipKey; photo?: ImageSourcePropType; servicePath?: string }> = {
  cleaning: { servicePath: '/services/daily_cleaning.jpg' },
  wash: { photo: PHOTOS.carWash },
  repair: { clip: 'technician' },
  beauty: { servicePath: '/services/salon_home.jpg' },
  stores: {},
};
