// SPDX-License-Identifier: Apache-2.0
// Invented decisions that no task depends on. They surround the relevant rule in the notes and
// memory arms, so finding it takes a lookup and not just an open file with one line in it.

const entries = [
  ['Release day', 'Releases go out on Tuesday mornings. Nothing ships on a Friday.'],
  ['Brand colour', 'The primary button is dark green (#0B4F3A) and is never used for warnings.'],
  ['Database backups', 'Backups are kept for 35 days and one is restored as a test every month.'],
  ['Newsletter tool', 'The newsletter stays with the current supplier until the contract ends.'],
  ['Office network', 'Guests use the separate guest network. The printer is not on it.'],
  ['Product photos', 'Photos are delivered as WebP at 1600 pixels on the long side.'],
  ['Support hours', 'Support answers between 9 and 16 on weekdays, and chat closes at 15.'],
  ['Return period', 'Customers have 60 days to return a product, counted from delivery.'],
  ['Gift wrapping', 'Gift wrapping is free in December and costs 25 kroner otherwise.'],
  [
    'Search supplier',
    'Site search moves off the hosted service once the index passes a million rows.',
  ],
  ['Meeting notes', 'Notes are written during the meeting and sent the same day.'],
  ['Font licence', 'The heading font is licensed for web only, so printed material uses another.'],
  ['Warehouse labels', 'Shelf labels show the short product name and a large barcode.'],
  ['Browser support', 'The shop supports the last two versions of each major browser.'],
  ['Feature flags', 'A feature flag is removed within one month of the feature being on for all.'],
  ['Dependency updates', 'Updates are merged weekly in one batch, security fixes at once.'],
  ['Free delivery', 'Delivery is free for orders above 499 kroner, before any gift card.'],
  ['Translations', 'Danish is written first and English is translated from it.'],
  ['Incident reviews', 'Every outage longer than ten minutes gets a written review within a week.'],
  ['Design files', 'Final designs live in the shared library; drafts stay with the designer.'],
  ['Stock counts', 'A full stock count happens twice a year, in January and August.'],
  ['Loyalty points', 'Points expire after 24 months without a purchase.'],
  ['Code ownership', 'Two people must know each service well enough to be on call for it.'],
  ['Analytics tool', 'Page analytics run without cookies, so the site needs no consent banner.'],
]

export const OTHER_DECISIONS = Object.freeze(
  entries.map(([topic, content]) => ({ topic, content })),
)
