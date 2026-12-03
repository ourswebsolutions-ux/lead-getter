'use strict';

// Category campaigns (WhatsApp and email) are tied to a lead category by its
// key: '<category id>' or 'none'. When a category is deleted its campaign is
// retired: stopped, hidden, and its key changed so no category can claim it.

const RETIRED = 'deleted:';
const isRetired = (key) => String(key || '').startsWith(RETIRED);
const retiredKey = (campaignId) => `${RETIRED}${campaignId}`;

// { name, createdAt (ms) | null } of a key in a map of the categories that
// exist now (key -> name, or { name, createdAt }); null when it is gone.
function categoryOf(names, key) {
  if (!names.has(key)) return null;
  const v = names.get(key);
  if (typeof v === 'string') return { name: v, createdAt: null };
  const at = typeof v.createdAt === 'number' ? v.createdAt : Date.parse(v.createdAt || '');
  return { name: String(v.name || ''), createdAt: Number.isFinite(at) ? at : null };
}

// A campaign made well before its category existed belonged to a deleted
// category whose id was given again (10 minutes leave room for clock changes).
const bornBefore = (campaignAt, categoryAt) => Number.isFinite(campaignAt) && Number.isFinite(categoryAt) && campaignAt < categoryAt - 10 * 60_000;

module.exports = { isRetired, retiredKey, categoryOf, bornBefore };
