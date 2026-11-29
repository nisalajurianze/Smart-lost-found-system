import test from 'node:test';
import assert from 'node:assert/strict';
import { randomToken, hashToken, safeEqual } from '../utils/security.js';
import { itemView, claimView } from '../utils/serializers.js';
import { emailTemplates, initEmailService, sendEmail } from '../services/emailService.js';
import { getFallbackAnalysis } from '../services/imageAnalysisService.js';
import Notification from '../models/Notification.js';
import ImageAnalysis from '../models/ImageAnalysis.js';
import { publicLocationView } from '../services/locationIntelligenceService.js';
import { validationResult } from 'express-validator';
import { createLostItemValidator, updateLostItemValidator, createFoundItemValidator, updateFoundItemValidator } from '../utils/validators.js';
import fs from 'node:fs';

test('opaque security tokens have entropy and stable hashing', () => {
  const first = randomToken(48);
  const second = randomToken(48);
  assert.notEqual(first, second);
  assert.ok(first.length >= 64);
  assert.equal(hashToken(first), hashToken(first));
  assert.notEqual(hashToken(first), first);
  assert.equal(safeEqual(first, first), true);
  assert.equal(safeEqual(first, second), false);
});

test('public item view hides reporter contact and connection metadata', () => {
  const item = {
    _id: 'item',
    userId: { _id: 'owner', fullName: 'Owner', email: 'owner@example.com', phone: '+94111111111', studentId: 'PRIVATE', profileImage: {} },
    connectedUserId: 'connected',
    connectedAt: new Date(),
    contactVisibility: 'request_only',
    contactPreference: 'both',
  };
  const result = itemView(item, { _id: 'viewer', role: 'user' });
  assert.equal(result.userId.email, undefined);
  assert.equal(result.userId.phone, undefined);
  assert.equal(result.userId.studentId, undefined);
  assert.equal(result.connectedUserId, undefined);
  assert.equal(result.connectedAt, undefined);
});

test('public item view exposes only privacy-safe media and projected location', () => {
  const item = {
    _id: 'item',
    userId: { _id: 'owner', fullName: 'Owner' },
    lostLocation: 'Room 4, Restricted Research Lab',
    storedAt: 'Locker behind the lab office',
    locationIntelligence: {
      canonicalId: 'secret-lab', canonicalName: 'Restricted Research Lab', area: 'Science block',
      sensitivity: 'restricted', verificationStatus: 'university-approved', needsReview: false,
    },
    images: [
      { url: 'https://cdn.example/legacy-original.jpg', publicId: 'legacy', privacyStatus: 'legacy_unreviewed' },
      {
        url: 'https://cdn.example/pixelated.jpg', publicId: 'safe-copy', privacyStatus: 'safe_public',
        originalAsset: { publicId: 'private-original', deliveryType: 'authenticated' },
      },
    ],
  };
  const result = itemView(item, null);
  assert.equal(result.lostLocation, 'Restricted university area');
  assert.equal(result.storedAt, 'Secure handover point shared after approval');
  assert.equal(result.locationIntelligence.canonicalId, undefined);
  assert.equal(result.locationIntelligence.canonicalName, undefined);
  assert.deepEqual(result.images, [{ url: 'https://cdn.example/pixelated.jpg', privacyStatus: 'safe_public' }]);
});

test('report uploads keep authenticated originals separate from stored public-safe pixels', () => {
  const service = fs.readFileSync(new URL('../services/cloudinaryService.js', import.meta.url), 'utf8');
  const lost = fs.readFileSync(new URL('../controllers/lostItemController.js', import.meta.url), 'utf8');
  const found = fs.readFileSync(new URL('../controllers/foundItemController.js', import.meta.url), 'utf8');
  assert.match(service, /authenticated:\s*true/);
  assert.match(service, /flags:\s*'force_strip'/);
  assert.match(service, /await verifyReportImages\(files, ownerId, \{ deferUnavailable: true \}\)/);
  assert.doesNotMatch(service, /effect:\s*'pixelate:/);
  assert.match(service, /privacyStatus:\s*'safe_public'/);
  assert.match(lost, /uploadMultipleReportImages\(req\.files \|\| \[\], 'lost-items', req\.user\._id\)/);
  assert.match(found, /uploadMultipleReportImages\(req\.files \|\| \[\], 'found-items', req\.user\._id\)/);
});

test('public reports exclude private location tags, pending photos and internal report data', () => {
  const report = {
    _id: 'report', userId: { _id: 'owner' }, foundLocation: 'Private storage room', storedAt: 'Locker aisle',
    tags: ['bag', 'private storage room', 'Locker aisle'], assistantSubmissionId: 'internal',
    duplicateCandidates: [{ itemId: 'internal match' }], aiKeywords: ['private storage room'],
    images: [{ _id: 'photo', url: '', privacyStatus: 'pending_review', originalAsset: { publicId: 'private' } }],
  };
  const anonymous = itemView(report, null);
  assert.deepEqual(anonymous.tags, ['bag']);
  assert.deepEqual(anonymous.images, []);
  for (const field of ['assistantSubmissionId', 'duplicateCandidates', 'aiKeywords']) {
    assert.equal(Object.hasOwn(anonymous, field), false);
  }
  const owner = itemView(report, { _id: 'owner' });
  assert.equal(owner.images[0].privacyStatus, 'pending_review');
  assert.equal(owner.images[0].originalAsset, undefined);
});

test('restricted public location intelligence withholds exact canonical identity', () => {
  const result = publicLocationView({
    best: {
      id: 'secret-lab', canonicalName: 'Restricted Research Lab', area: 'Science block',
      verificationStatus: 'university-approved', sensitivity: 'restricted',
    },
    confidence: 100,
  });
  assert.equal(result.id, undefined);
  assert.equal(result.canonicalName, undefined);
  assert.equal(result.area, 'Restricted university area');
  assert.equal(result.precision, 'withheld');
});

test('anonymous viewers cannot match an absent connected-user identifier', () => {
  const result = itemView({
    userId: { _id: 'owner', fullName: 'Owner', email: 'owner@example.com', phone: '+94111111111' },
    connectedUserId: null,
    contactVisibility: 'request_only',
    contactPreference: 'both',
  }, null);
  assert.equal(result.userId.email, undefined);
  assert.equal(result.userId.phone, undefined);
});

test('legacy public contact flag cannot bypass approved contact sharing', () => {
  const item = {
    userId: { _id: 'owner', fullName: 'Owner', email: 'owner@example.com', phone: '+94111111111', profileImage: {} },
    contactVisibility: 'public',
    contactPreference: 'email',
  };
  const result = itemView(item, null);
  assert.equal(result.userId.email, undefined);
  assert.equal(result.userId.phone, undefined);
  assert.equal(result.contactVisibility, 'request_only');
});

test('lost and found report requests accept both private settings and reject the legacy public setting', async () => {
  for (const validators of [createLostItemValidator, updateLostItemValidator, createFoundItemValidator, updateFoundItemValidator]) {
    for (const visibility of [undefined, 'request_only', 'private', 'public']) {
      const req = { body: visibility === undefined ? {} : { contactVisibility: visibility } };
      for (const validator of validators) await validator.run(req);
      const contactError = validationResult(req).array().some((error) => error.path === 'contactVisibility');
      assert.equal(contactError, visibility === 'public');
    }
  }
});

test('report contact visibility applies to the approved participant and respects the selected channel', async () => {
  const reporter = { _id: 'owner', fullName: 'Owner', email: 'owner@example.com', phone: '+94111111111' };
  const claimant = { _id: 'claimant', email: 'claimant@example.com', phone: '+94222222222' };
  const report = { _id: 'item', userId: reporter, connectedUserId: claimant._id, contactPreference: 'email', contactVisibility: 'private' };
  const claim = { claimantId: claimant, status: 'approved', isContactShared: true, foundItemId: report };

  assert.equal(itemView(report, claimant).userId.email, undefined);
  assert.equal(itemView(report, reporter).userId.email, reporter.email);
  assert.equal((await claimView(claim, claimant)).foundItemId.userId.email, undefined);
  assert.equal((await claimView(claim, { role: 'admin' })).foundItemId.userId.phone, reporter.phone);

  report.contactVisibility = 'request_only';
  const details = itemView(report, claimant).userId;
  const approved = (await claimView(claim, claimant)).foundItemId.userId;
  assert.equal(details.email, reporter.email);
  assert.equal(details.phone, undefined);
  assert.equal(approved.email, reporter.email);
  assert.equal(approved.phone, undefined);
});

test('an approved matched claim respects the other report\'s privacy setting', async () => {
  const reporter = { _id: 'owner' };
  const claimant = { _id: 'claimant', email: 'claimant@example.com', phone: '+94222222222' };
  const linkedReport = { userId: claimant._id, contactVisibility: 'private', contactPreference: 'phone' };
  const claim = {
    claimantId: claimant, status: 'approved', isContactShared: true, lostItemId: { userId: reporter },
    matchId: { _id: 'match-id', foundItemId: linkedReport },
  };
  const privateResult = await claimView(claim, reporter);
  assert.equal(privateResult.claimantId.email, undefined);
  assert.equal(privateResult.claimantId.phone, undefined);
  assert.equal(privateResult.matchId, 'match-id');
  linkedReport.contactVisibility = 'request_only';
  const sharedResult = await claimView(claim, reporter);
  assert.equal(sharedResult.claimantId.email, undefined);
  assert.equal(sharedResult.claimantId.phone, claimant.phone);
  assert.equal((await claimView({ ...claim, matchId: 'match-id' }, reporter)).claimantId.phone, undefined);
});

test('claim evidence and both parties contacts stay private from outsiders', async () => {
  const claim = {
    _id: 'claim',
    claimantId: { _id: 'claimant', fullName: 'Claimant', email: 'claimant@example.com', phone: '+94222222222', studentId: 'SECRET', profileImage: {} },
    foundItemId: {
      _id: 'item',
      userId: { _id: 'reporter', fullName: 'Reporter', email: 'reporter@example.com', phone: '+94333333333', studentId: 'SECRET2', profileImage: {} },
    },
    proofDescription: 'A private serial number',
    proofImages: [{ publicId: 'private-proof' }],
    status: 'pending',
    isContactShared: false,
  };
  const result = await claimView(claim, { _id: 'outsider', role: 'user' }, async () => ({ url: 'signed' }));
  assert.equal(result.proofDescription, 'Private ownership evidence');
  assert.deepEqual(result.proofImages, []);
  assert.equal(result.claimantId.email, undefined);
  assert.equal(result.foundItemId.userId.email, undefined);
});

test('claim contact stays private until approval and explicit sharing are both present', async () => {
  const base = {
    claimantId: { _id: 'claimant', fullName: 'Claimant', email: 'claimant@example.com', phone: '+94222222222' },
    foundItemId: { _id: 'item', userId: { _id: 'reporter', fullName: 'Reporter', email: 'reporter@example.com', phone: '+94333333333' } },
    proofDescription: 'Private proof details', proofImages: [], verificationAnswers: [],
  };
  const rejected = await claimView({ ...base, status: 'rejected', isContactShared: true }, { _id: 'claimant', role: 'user' });
  assert.equal(rejected.foundItemId.userId.email, undefined);
  const approvedNotShared = await claimView({ ...base, status: 'approved', isContactShared: false }, { _id: 'claimant', role: 'user' });
  assert.equal(approvedNotShared.foundItemId.userId.email, undefined);
  const approvedShared = await claimView({ ...base, status: 'approved', isContactShared: true }, { _id: 'claimant', role: 'user' });
  assert.equal(approvedShared.foundItemId.userId.email, 'reporter@example.com');
});

test('claim handover and taxonomy enforce approved bindings with bounded report suggestions', () => {
  const workflow = fs.readFileSync(new URL('../services/itemWorkflowService.js', import.meta.url), 'utf8');
  const claims = fs.readFileSync(new URL('../controllers/claimController.js', import.meta.url), 'utf8');
  const categories = fs.readFileSync(new URL('../routes/categoryRoutes.js', import.meta.url), 'utf8');
  assert.match(workflow, /approvedClaimForItem/);
  assert.match(workflow, /_id:\s*claim\.matchId/);
  assert.match(workflow, /claim\.isContactShared = false/);
  assert.match(claims, /claim\.status !== 'approved'/);
  assert.match(claims, /other\.isContactShared = false/);
  assert.match(categories, /router\.post\('\/report-auto-create', protect, reportAutoCreateLimiter, createCategoryValidator, validate, autoCreateCategory\)/);
  assert.match(categories, /router\.post\('\/auto-create', protect, authorize\('admin'\), autoCreateCategory\)/);
});

test('email templates escape untrusted values and unknown templates fail closed', async () => {
  const rendered = emailTemplates.claimRejected({ name: '<script>', itemName: 'Wallet', reason: '<img onerror=x>' });
  assert.ok(!rendered.html.includes('<script>'));
  assert.ok(rendered.html.includes('&lt;script&gt;'));
  initEmailService();
  await assert.rejects(() => sendEmail({ to: 'user@example.com', template: 'unknown-template' }), /Unsupported email template/);
});

test('fallback image analysis is bounded and does not infer people', () => {
  const result = getFallbackAnalysis('Black Dell Laptop', 'Silver sticker on lid');
  assert.ok(result.labels.length <= 12);
  assert.ok(result.colors.includes('black'));
  assert.equal(result.provider, 'fallback');
  assert.equal(Object.hasOwn(result, 'rawResponse'), false);
});

test('dedupe and AI analysis indexes enforce one-record semantics', () => {
  const notificationIndex = Notification.schema.indexes().find(([keys]) => keys.userId === 1 && keys.dedupeKey === 1);
  assert.equal(notificationIndex?.[1]?.unique, true);
  assert.deepEqual(notificationIndex?.[1]?.partialFilterExpression, { dedupeKey: { $type: 'string' } });
  const analysisIndex = ImageAnalysis.schema.indexes().find(([keys]) => keys.itemType === 1 && keys.itemId === 1);
  assert.equal(analysisIndex?.[1]?.unique, true);
});
