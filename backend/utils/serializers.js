import { normalizeReportContactVisibility } from './reportContact.js';

const id = (value) => value?._id?.toString?.() || value?.toString?.() || '';
// Lean queries still contain BSON ObjectIds. structuredClone strips their
// prototype/toJSON and exposes byte buffers instead of usable IDs on the wire.
export const cloneForView = (value) => {
  if (value == null || typeof value !== 'object') return value;
  if (typeof value.toHexString === 'function') return value.toHexString();
  if (value instanceof Date) return new Date(value.getTime());
  if (typeof value.toObject === 'function') return cloneForView(value.toObject());
  if (Array.isArray(value)) return value.map(cloneForView);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneForView(entry)]));
};
const plain = (value) => cloneForView(value || {});

export const minimalUser = (user) => user ? { _id: user._id, fullName: user.fullName, profileImage: user.profileImage } : null;
export const contactUser = (user, { includeStudentId = false } = {}) => {
  if (!user) return null;
  const output = { ...minimalUser(user), email: user.email || '', phone: user.phone || '' };
  if (includeStudentId) output.studentId = user.studentId || '';
  return output;
};

const reportContactUser = (user, preference) => user ? ({
  ...minimalUser(user),
  ...(preference !== 'phone' ? { email: user?.email || '' } : {}),
  ...(preference !== 'email' ? { phone: user?.phone || '' } : {}),
}) : null;

const publicLocationProjection = (output) => {
  const location = output.locationIntelligence || {};
  const verified = !location.needsReview && ['map-source-verified', 'field-verified', 'university-approved'].includes(location.verificationStatus);
  if (!verified || !location.sensitivity) {
    return { label: 'Location shared privately', intelligence: { precision: 'withheld', needsReview: true } };
  }
  if (location.sensitivity === 'restricted') {
    return {
      label: 'Restricted university area',
      intelligence: { sensitivity: 'restricted', verificationStatus: location.verificationStatus, precision: 'withheld', needsReview: false },
    };
  }
  if (location.sensitivity === 'zone-only') {
    const area = location.area || 'University area';
    return {
      label: area,
      intelligence: { area, sensitivity: 'zone-only', verificationStatus: location.verificationStatus, precision: 'approximate', needsReview: false },
    };
  }
  const label = location.canonicalName || location.area || 'University area';
  return {
    label,
    intelligence: {
      canonicalName: location.canonicalName || '',
      area: location.area || '',
      sensitivity: 'public',
      verificationStatus: location.verificationStatus,
      precision: 'exact-public',
      needsReview: false,
    },
  };
};

const publicImages = (images) => (images || [])
  .filter((image) => image?.privacyStatus === 'safe_public' && image?.url)
  .map((image) => ({
    url: image.url,
    privacyStatus: 'safe_public',
    ...(image.accessibilityAlt?.status === 'approved' ? { accessibilityAlt: image.accessibilityAlt } : {}),
  }));

const publicItemFields = [
  '_id', 'itemName', 'category', 'description', 'brand', 'model', 'colors', 'material', 'uniqueFeatures',
  'lostDate', 'foundDate', 'status', 'createdAt', 'updatedAt', 'contactPreference', 'contactVisibility', 'reportQuality', 'userId',
];

const normalizedTag = (value) => String(value || '').normalize('NFKC').trim().toLowerCase();

const publicItemView = (item) => {
  const fields = Object.fromEntries(publicItemFields.filter((field) => Object.hasOwn(item, field)).map((field) => [field, item[field]]));
  const location = publicLocationProjection(item);
  const privateLocation = ['lostLocation', 'foundLocation', 'storedAt']
    .map((field) => normalizedTag(item[field]).slice(0, 100))
    .filter((value) => value && value !== normalizedTag(location.label));
  return {
    ...fields,
    ...(Object.hasOwn(item, 'lostLocation') ? { lostLocation: location.label } : {}),
    ...(Object.hasOwn(item, 'foundLocation') ? { foundLocation: location.label } : {}),
    ...(Object.hasOwn(item, 'storedAt') ? { storedAt: 'Secure handover point shared after approval' } : {}),
    locationIntelligence: location.intelligence,
    images: publicImages(item.images),
    tags: (item.tags || []).filter((tag) => !privateLocation.some((value) => normalizedTag(tag).includes(value))),
  };
};

export const itemView = (item, viewer) => {
  const output = plain(item);
  const reporter = output.userId;
  const viewerId = id(viewer);
  const owner = Boolean(viewerId) && id(reporter) === viewerId;
  const connected = Boolean(viewerId) && id(output.connectedUserId) === viewerId;
  const admin = viewer?.role === 'admin';
  output.contactVisibility = normalizeReportContactVisibility(output.contactVisibility);
  const maySeeContact = owner || admin || (connected && output.contactVisibility !== 'private');
  output.userId = maySeeContact
    ? reportContactUser(reporter, output.contactPreference)
    : minimalUser(reporter);
  if (!owner && !connected && !admin) return publicItemView(output);
  output.images = (output.images || [])
    .filter((image) => owner || admin || (image.privacyStatus === 'safe_public' && image.url))
    .map(({ originalAsset: _originalAsset, ...image }) => image);
  if (!owner && !admin) delete output.duplicateCandidates;
  delete output.__v;
  return output;
};

export const claimView = async (claim, viewer, privateAssetView) => {
  const output = plain(claim);
  const claimant = output.claimantId;
  const itemField = output.foundItemId ? 'foundItemId' : 'lostItemId';
  const reporter = output[itemField]?.userId;
  const item = output[itemField] ? itemView(output[itemField], viewer) : null;
  const viewerId = id(viewer);
  const isAdmin = viewer?.role === 'admin';
  const isClaimant = Boolean(viewerId) && id(claimant) === viewerId;
  const isReporter = Boolean(viewerId) && id(reporter) === viewerId;
  const contactUnlocked = output.status === 'approved' && output.isContactShared === true;
  const reciprocal = output.foundItemId ? output.matchId?.lostItemId : output.matchId?.foundItemId;
  const reciprocalAllowsContact = !output.matchId || (
    reciprocal?.userId && id(reciprocal.userId) === id(claimant) && reciprocal.contactVisibility !== 'private'
  );

  if (isAdmin || isClaimant) output.claimantId = contactUser(claimant, { includeStudentId: isAdmin });
  else if (isReporter && contactUnlocked && reciprocalAllowsContact) {
    output.claimantId = reciprocal ? reportContactUser(claimant, reciprocal.contactPreference) : contactUser(claimant, { includeStudentId: true });
  } else output.claimantId = minimalUser(claimant);

  if (item) {
    output[itemField] = item;
    item.contactVisibility = normalizeReportContactVisibility(item.contactVisibility);
    if (isAdmin || isReporter) item.userId = contactUser(reporter, { includeStudentId: isAdmin });
    else if (isClaimant && contactUnlocked && item.contactVisibility !== 'private') {
      item.userId = reportContactUser(reporter, item.contactPreference);
    } else item.userId = minimalUser(reporter);
  }
  if (output.matchId) output.matchId = id(output.matchId);
  if (!isAdmin) {
    if (output.riskAssessment) output.riskAssessment = { level: output.riskAssessment.level, requiresHumanReview: output.riskAssessment.requiresHumanReview, policy: 'advisory-only' };
  }
  if (!(isAdmin || isClaimant || isReporter)) {
    output.proofDescription = 'Private ownership evidence';
    output.proofImages = [];
    output.verificationAnswers = [];
  } else if (privateAssetView) {
    output.proofImages = (await Promise.all((output.proofImages || []).map(privateAssetView))).filter(Boolean);
  }
  delete output.__v;
  return output;
};
