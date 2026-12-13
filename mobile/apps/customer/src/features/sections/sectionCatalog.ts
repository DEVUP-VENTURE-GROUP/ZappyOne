/**
 * The four service sections behind the bottom bar (Cleaning, Wash, Repair,
 * Beauty): their look, their words, and which catalog services each holds.
 *
 * A section only lists catalog codes. Services are resolved from the live
 * catalog at run time, so a code the catalog does not have is simply skipped:
 * nothing is invented here, no name, price or rating.
 */

export type SectionKey = 'cleaning' | 'wash' | 'repair' | 'beauty';

export interface SectionGroup { title: string; codes: string[] }
/** A switch at the top of the list (Car / Bike, Women / Men): each choice has its own groups. */
export interface SectionChoice { key: string; label: string; groups: SectionGroup[] }

export interface SectionTheme {
  /** Hero gradient, top to bottom. */
  hero: readonly [string, string];
  /** Text on the hero. */
  ink: string;
  sub: string;
  /** Buttons, prices and selected chips. */
  accent: string;
  /** The soft wash behind the list. */
  page: string;
  /** Light or dark status bar over the hero. */
  dark: boolean;
}

export interface SectionDef {
  key: SectionKey;
  /** Tab label. */
  label: string;
  title: string;
  subtitle: string;
  theme: SectionTheme;
  choices: SectionChoice[];
}

export const SECTIONS: Record<SectionKey, SectionDef> = {
  cleaning: {
    key: 'cleaning',
    label: 'Cleaning',
    title: 'Cleaning, made effortless.',
    subtitle: 'Every space. Every surface.',
    theme: { hero: ['#E3F6FF', '#AEE4F7'], ink: '#062F4A', sub: '#2D5D78', accent: '#0083B8', page: '#F3FAFD', dark: false },
    choices: [{
      key: 'all', label: 'All',
      groups: [
        { title: 'Everyday cleaning', codes: ['daily_cleaning', 'bathroom_balcony', 'dish_kitchen'] },
        { title: 'Deep cleaning', codes: ['sofa_mattress', 'water_tank_care', 'pest_control'] },
        { title: 'Laundry & tidying', codes: ['laundry_ironing', 'laundry_pickup', 'home_organising', 'plant_party'] },
      ],
    }],
  },
  wash: {
    key: 'wash',
    label: 'Wash',
    title: 'Keep your ride looking its best.',
    subtitle: 'Washing, detailing and care at your parking spot.',
    theme: { hero: ['#0A3D91', '#0755D9'], ink: '#FFFFFF', sub: '#CFE3FF', accent: '#0755D9', page: '#F2F7FF', dark: true },
    choices: [
      {
        key: 'car', label: 'Car',
        groups: [
          { title: 'Wash & detailing', codes: ['car_detailing'] },
          { title: 'Service & repair', codes: ['four_wheeler', 'vehicle_pickup'] },
          { title: 'On the road', codes: ['roadside_help'] },
        ],
      },
      {
        key: 'bike', label: 'Bike',
        groups: [
          { title: 'Service & repair', codes: ['two_wheeler'] },
          { title: 'On the road', codes: ['roadside_help'] },
        ],
      },
    ],
  },
  repair: {
    key: 'repair',
    label: 'Repair',
    title: 'Repairs & upgrades, made easier.',
    subtitle: 'Diagnosed first, priced before work starts.',
    theme: { hero: ['#0B4744', '#127A72'], ink: '#FFFFFF', sub: '#BFE7E2', accent: '#0F6F68', page: '#F2FAF9', dark: true },
    choices: [{
      key: 'all', label: 'All',
      groups: [
        { title: 'Electrician, plumber & AC', codes: ['electrical', 'plumbing', 'appliance'] },
        { title: 'Phones & laptops', codes: ['mobile_repair', 'laptop_repair'] },
        { title: 'Appliances', codes: ['appliance_repair', 'appliance_install', 'ro_service'] },
        { title: 'Around the home', codes: ['carpentry', 'locks_mounting', 'handyman'] },
        { title: 'Vehicles', codes: ['two_wheeler', 'four_wheeler'] },
      ],
    }],
  },
  beauty: {
    key: 'beauty',
    label: 'Beauty',
    title: 'Beauty & Wellness.',
    subtitle: 'Expert care, at your convenience.',
    theme: { hero: ['#F6ECDF', '#E6CFB3'], ink: '#3E2517', sub: '#7A5A45', accent: '#9A6B2F', page: '#FBF7F2', dark: false },
    choices: [
      {
        key: 'women', label: 'Women',
        groups: [
          { title: 'Salon at home', codes: ['salon_home'] },
          { title: 'Makeup & mehndi', codes: ['makeup_mehndi'] },
          { title: 'Wellness', codes: ['massage_wellness'] },
        ],
      },
      {
        key: 'men', label: 'Men',
        groups: [
          { title: 'Grooming', codes: ['mens_grooming'] },
          { title: 'Wellness', codes: ['massage_wellness'] },
        ],
      },
    ],
  },
};

export const SECTION_ORDER: SectionKey[] = ['cleaning', 'wash', 'repair', 'beauty'];

/** Every catalog code a section shows, once. */
export const sectionCodes = (def: SectionDef) => [...new Set(def.choices.flatMap((c) => c.groups.flatMap((g) => g.codes)))];

export interface CatalogServiceLike { code: string; name: string; path: string }

/**
 * A section's groups filled from the catalog: unknown codes dropped, empty
 * groups dropped, and an optional search narrowing by name.
 */
export function resolveGroups<S extends CatalogServiceLike>(groups: SectionGroup[], byCode: Map<string, S>, query = ''): { title: string; services: S[] }[] {
  const q = query.trim().toLowerCase();
  return groups
    .map((g) => ({ title: g.title, services: g.codes.map((c) => byCode.get(c)).filter((s): s is S => !!s && (!q || s.name.toLowerCase().includes(q))) }))
    .filter((g) => g.services.length);
}
