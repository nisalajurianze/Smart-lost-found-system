import LostItem from '../models/LostItem.js';
import FoundItem from '../models/FoundItem.js';
import { deleteImage, downloadPrivateReportImage, publishReviewedReportImage } from './cloudinaryService.js';
import { verifyReportImages } from './imageAnalysisService.js';

const reviewPendingReportPhotos = async (itemType, itemId, { finalAttempt = false } = {}) => {
  const Model = itemType === 'FoundItem' ? FoundItem : LostItem;
  const activeReport = { _id: itemId, isDeleted: { $ne: true }, isArchived: { $ne: true } };
  const pendingStatus = 'pending_review';
  const report = await Model.findOne(activeReport).select('images').lean();
  let published = false;
  for (const image of report?.images || []) {
    if (image.privacyStatus !== pendingStatus) continue;
    const awaitingReview = { ...activeReport, images: { $elemMatch: { _id: image._id, privacyStatus: pendingStatus } } };
    let publicCopy;
    let privacyStatus = 'safe_public';
    try {
      const file = await downloadPrivateReportImage(image.originalAsset);
      await verifyReportImages([file]);
      const folder = itemType === 'FoundItem' ? 'found-items' : 'lost-items';
      publicCopy = await publishReviewedReportImage(file.buffer, folder);
    } catch (error) {
      if (['IMAGE_PRIVACY_REVIEW', 'IMAGE_NOT_ALLOWED'].includes(error.code)) {
        privacyStatus = 'review_rejected';
      } else {
        if (!finalAttempt) throw new Error('Private report photo review temporarily unavailable', { cause: error });
        privacyStatus = 'review_unavailable';
      }
    }
    const fields = Object.fromEntries(Object.entries({ ...publicCopy, privacyStatus }).map(([field, value]) => [`images.$.${field}`, value]));
    let committed = false;
    try {
      const result = await Model.updateOne(awaitingReview, { $set: fields });
      committed = result.modifiedCount === 1;
      published ||= committed && Boolean(publicCopy);
    } finally {
      if (publicCopy && !committed) await deleteImage(publicCopy).catch(() => undefined);
    }
  }
  return published;
};

export { reviewPendingReportPhotos };
