import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { AlertCircle, Check, ChevronLeft, ChevronRight, FileCheck2, Image as ImageIcon, MapPin, ShieldCheck, Trash2, WifiOff } from 'lucide-react';
import { createNewLostReport, fetchLostItemById, updateLostReport } from '../../redux/slices/lostItemSlice';
import { createNewFoundReport, fetchFoundItemById, updateFoundReport } from '../../redux/slices/foundItemSlice';
import { fetchCategories } from '../../redux/slices/categorySlice';
import aiService from '../../services/aiService';
import Button from './Button';
import Input from './Input';
import Textarea from './Textarea';
import Select from './Select';
import ImageUpload from './ImageUpload';
import CreatableCategorySelect from './CreatableCategorySelect';
import AISuggestionReview from './AISuggestionReview';
import ItemAttributeFields from './ItemAttributeFields';
import LocationAssistant from './LocationAssistant';
import ImagePrivacyReview from './ImagePrivacyReview';
import { createPrivacySafeImage, IMAGE_REDACTION_ERROR_CODES, imageFileKey, normalizeRedactionRegions } from '../../utils/imageRedaction';
import ConfirmDialog from './ConfirmDialog';
import ProfileCompletionModal from '../modals/ProfileCompletionModal';
import { useLanguage } from '../../i18n/LanguageContext';
import { consumeAssistantReportDraft } from '../../utils/assistantReportDraft';
import { getCategoryIcon } from '../../utils/helpers';
import { reportErrorsForForm, reportFieldSteps as fieldStep } from '../../utils/reportErrors';

const stepDefinitions = [
  { id: 1, labelKey: 'report.stepPhoto', icon: ImageIcon },
  { id: 2, labelKey: 'report.stepDetails', icon: FileCheck2 },
  { id: 3, labelKey: 'report.stepLocation', icon: MapPin },
  { id: 4, labelKey: 'report.stepPrivacy', icon: ShieldCheck },
];

const emptyForm = {
  itemName: '', category: '', description: '', brand: '', model: '', colors: '', material: '', uniqueFeatures: '', tags: '',
  location: '', date: '', storedAt: '', contactPreference: 'both', contactVisibility: 'request_only',
};

const contactVisibilityValues = ['request_only', 'private'];
const normalizeContactVisibility = (value) => value === 'private' ? 'private' : 'request_only';

const toLocalDateTime = (value) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 16);
};

const itemToForm = (item, isLost) => ({
  itemName: item?.itemName || '',
  category: typeof item?.category === 'string' ? item.category : item?.category?.name || '',
  description: item?.description || '',
  brand: item?.brand || '',
  model: item?.model || '',
  colors: Array.isArray(item?.colors) ? item.colors.join(', ') : item?.colors || '',
  material: item?.material || '',
  uniqueFeatures: Array.isArray(item?.uniqueFeatures) ? item.uniqueFeatures.join(', ') : item?.uniqueFeatures || '',
  tags: Array.isArray(item?.tags) ? item.tags.join(', ') : item?.tags || '',
  location: (isLost ? item?.lostLocation : item?.foundLocation) || '',
  date: toLocalDateTime(isLost ? item?.lostDate : item?.foundDate),
  storedAt: item?.storedAt || '',
  contactPreference: item?.contactPreference || 'both',
  contactVisibility: normalizeContactVisibility(item?.contactVisibility),
});

const ReportItemWizard = ({ mode, itemId = null }) => {
  const { t, language } = useLanguage();
  const isLost = mode === 'lost';
  const isEdit = Boolean(itemId);
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { categories } = useSelector((state) => state.categories);
  const { user } = useSelector((state) => state.auth);
  const itemState = useSelector((state) => isLost ? state.lostItems : state.foundItems);
  const currentItem = itemState.currentItem;
  const itemLoading = itemState.isLoading;
  const principalId = user?._id || 'guest';
  const draftKey = `lf-report-draft:${mode}:${isEdit ? `edit:${itemId}` : 'create'}:${principalId}`;

  const [form, setForm] = useState(emptyForm);
  const [images, setImages] = useState([]);
  const [existingImages, setExistingImages] = useState([]);
  const [deletedImages, setDeletedImages] = useState([]);
  const [step, setStep] = useState(1);
  const [errors, setErrors] = useState({});
  const [errorField, setErrorField] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [aiSuggestion, setAISuggestion] = useState(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false);
  const [isProfileModalOpen, setIsProfileModalOpen] = useState(false);
  const [isInitialised, setIsInitialised] = useState(false);
  const [hasRequestedItem, setHasRequestedItem] = useState(false);
  const [reportAssessment, setReportAssessment] = useState(null);
  const [isAssessing, setIsAssessing] = useState(false);
  const [isPrivacyScanning, setIsPrivacyScanning] = useState(false);
  const [isPreparingPhoto, setIsPreparingPhoto] = useState(false);
  const [isRedacting, setIsRedacting] = useState(false);
  const [imagePrivacyReviews, setImagePrivacyReviews] = useState([]);
  const [isOnline, setIsOnline] = useState(() => typeof navigator === 'undefined' ? true : navigator.onLine);
  const [uploadProgress, setUploadProgress] = useState(null);
  const reportForm = useRef(null);
  const privacyScanId = useRef(0);
  const assessmentRequest = useRef(null);
  const submitting = useRef(false);
  const photoWorkPending = isPreparingPhoto || isPrivacyScanning || isRedacting;
  const navigationBusy = isLoading || photoWorkPending;
  const hasUnavailableReview = imagePrivacyReviews.some((review) => review.status === 'scan-unavailable');
  const steps = useMemo(() => stepDefinitions.map((entry) => ({ ...entry, label: t(entry.labelKey) })), [t]);
  const locale = language === 'si' ? 'si-LK' : language === 'ta' ? 'ta-LK' : 'en-US';

  const update = (field, value) => {
    setForm((current) => ({ ...current, [field]: value }));
    setErrors((current) => {
      if (!Object.hasOwn(current, field)) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };

  useEffect(() => () => assessmentRequest.current?.abort(), []);

  useEffect(() => {
    if (!errorField || fieldStep[errorField] !== step) return;
    const formElement = reportForm.current;
    const targetId = errorField === 'images' ? 'report-image-upload' : errorField === 'submit' ? 'report-submit' : errorField;
    const photoCorrection = errorField === 'images' ? formElement?.querySelector('[data-report-photo-correction]:not(:disabled)') : null;
    const target = photoCorrection
      || formElement?.querySelector(`#${targetId}:not(:disabled)`)
      || formElement?.querySelector('[data-report-step]');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center' });
    setErrorField(null);
  }, [errorField, step]);

  useEffect(() => {
    if (categories.length === 0) dispatch(fetchCategories());
  }, [categories.length, dispatch]);

  useEffect(() => {
    const updateConnectivity = () => setIsOnline(navigator.onLine);
    window.addEventListener('online', updateConnectivity);
    window.addEventListener('offline', updateConnectivity);
    return () => {
      window.removeEventListener('online', updateConnectivity);
      window.removeEventListener('offline', updateConnectivity);
    };
  }, []);

  useEffect(() => {
    if (isEdit && itemId) {
      setHasRequestedItem(true);
      dispatch(isLost ? fetchLostItemById(itemId) : fetchFoundItemById(itemId));
    }
  }, [dispatch, isEdit, isLost, itemId]);

  useEffect(() => {
    if (!isEdit && user && (!user.phone || !user.studentId)) setIsProfileModalOpen(true);
  }, [isEdit, user]);

  useEffect(() => {
    if (isInitialised) return;
    if (isEdit && (!currentItem || currentItem._id !== itemId)) return;

    const sourceForm = isEdit ? itemToForm(currentItem, isLost) : emptyForm;

    let nextForm = sourceForm;
    let nextStep = 1;
    if (!isEdit) {
      const assistantDraft = consumeAssistantReportDraft({ principalId, reportType: mode });
      if (assistantDraft) {
        nextForm = { ...sourceForm, ...assistantDraft.fields };
        nextStep = 2;
        setDraftRestored(true);
      }
    }
    try {
      const raw = localStorage.getItem(draftKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.form && typeof parsed.form === 'object') {
          nextForm = { ...sourceForm, ...parsed.form };
          if (!contactVisibilityValues.includes(nextForm.contactVisibility)) nextForm.contactVisibility = sourceForm.contactVisibility;
          nextStep = Math.max(1, Math.min(4, Number(parsed.step) || 1));
          setDraftRestored(true);
        }
      }
    } catch {
      localStorage.removeItem(draftKey);
    }

    setForm({ ...emptyForm, ...nextForm, category: String(nextForm.category || '') });
    setStep(nextStep);
    if (isEdit) setExistingImages(Array.isArray(currentItem.images) ? currentItem.images : []);
    setDeletedImages([]);
    setImages([]);
    setImagePrivacyReviews([]);
    setIsInitialised(true);
  }, [currentItem, draftKey, isEdit, isInitialised, isLost, itemId, mode, principalId]);

  useEffect(() => {
    if (!isInitialised) return undefined;
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(draftKey, JSON.stringify({ form, step, updatedAt: new Date().toISOString() }));
      } catch {
        // Storage may be disabled; the report remains usable without autosave.
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [draftKey, form, isInitialised, step]);

  const categoryOptions = useMemo(() => {
    const values = categories.map((category) => ({
      value: category.name,
      label: `${category.icon && category.icon !== '📦' ? category.icon : getCategoryIcon(category.name)} ${category.name}`,
    }));
    const name = form.category;
    if (name && !values.some((option) => option.value === name)) {
      const suggestedIcon = aiSuggestion?.category === name ? aiSuggestion.categoryIcon : '';
      const icon = suggestedIcon && suggestedIcon !== '📦' ? suggestedIcon : getCategoryIcon(name);
      values.push({ value: name, label: `${icon} ${name}` });
    }
    return values;
  }, [aiSuggestion, categories, form.category]);

  const applySuggestionField = (field, value) => {
    const text = Array.isArray(value) ? value.join(', ') : String(value || '');
    update(field === 'uniqueMarks' ? 'uniqueFeatures' : field, field === 'category' ? text.trim() : text);
  };

  const applyAllSuggestions = () => {
    if (!aiSuggestion) return;
    for (const field of ['itemName', 'category', 'description', 'tags', 'brand', 'model', 'colors', 'material', 'uniqueMarks']) {
      if (aiSuggestion[field]) applySuggestionField(field, aiSuggestion[field]);
    }
    toast.success(t('report.suggestionsApplied'));
  };

  const handleImageChange = async (nextImages) => {
    const scanId = privacyScanId.current + 1;
    privacyScanId.current = scanId;
    const nextKeys = new Set(nextImages.map(imageFileKey));
    const retainedReviews = imagePrivacyReviews.filter((review) => nextKeys.has(review.key) && review.status !== 'scan-unavailable');
    const reviewedKeys = new Set(retainedReviews.map((review) => review.key));
    const filesToReview = nextImages.filter((file) => !reviewedKeys.has(imageFileKey(file)));

    setImages(nextImages);
    setImagePrivacyReviews(retainedReviews);
    setErrors((current) => {
      const next = { ...current };
      delete next.images;
      return next;
    });
    if (filesToReview.length === 0) {
      setIsPrivacyScanning(false);
      return;
    }

    setIsPrivacyScanning(true);
    const toastId = toast.loading(t('report.checkingPhotos', { count: filesToReview.length }));
    const newReviews = [];
    const rejectedKeys = new Set();
    const rejectionMessages = [];
    let firstSuggestion = null;

    try {
      for (const file of filesToReview) {
        const key = imageFileKey(file);
        try {
          const response = await aiService.suggestDetailsFromImage(file);
          const suggestion = response?.data;
          if (!suggestion) throw new Error(t('report.imageReviewUnavailable'));
          if (suggestion.isSpam || suggestion.isItemPhoto !== true || suggestion.moderationDecision === 'reject') {
            rejectedKeys.add(key);
            rejectionMessages.push(`${file.name || t('report.selectedPhoto')}: ${suggestion.rejectionMessage || t('report.moderationRemoved', { count: 1 })}`);
            continue;
          }
          const regions = normalizeRedactionRegions(suggestion.redactionRegions);
          const warnings = (Array.isArray(suggestion.privacyWarnings) ? suggestion.privacyWarnings : [])
            .map((warning) => String(warning || '').trim().slice(0, 240))
            .filter(Boolean)
            .slice(0, 10);
          const status = regions.length > 0
            ? 'redaction-required'
            : (warnings.length > 0 || suggestion.moderationDecision === 'review' ? 'manual-review' : 'safe');
          newReviews.push({ key, fileName: file.name || t('report.selectedPhoto'), regions, warnings, status, moderationDecision: suggestion.moderationDecision, isItemPhoto: suggestion.isItemPhoto });
          if (!firstSuggestion) firstSuggestion = suggestion;
        } catch (error) {
          if ([400, 413, 415].includes(error?.statusCode)) {
            rejectedKeys.add(key);
            rejectionMessages.push(`${file.name}: ${error.message}`);
          } else {
            newReviews.push({ key, status: 'scan-unavailable' });
          }
        }
      }

      if (scanId !== privacyScanId.current) {
        toast.dismiss(toastId);
        return;
      }
      setImages((current) => current.filter((file) => !rejectedKeys.has(imageFileKey(file))));
      setImagePrivacyReviews([...retainedReviews, ...newReviews]);
      if (firstSuggestion) {
        setAISuggestion(firstSuggestion);
        if (firstSuggestion.category) {
          setForm((current) => current.category ? current : { ...current, category: firstSuggestion.category.trim() });
        }
      }
      if (rejectedKeys.size > 0) {
        const message = rejectionMessages.join('\n');
        setErrors((current) => ({ ...current, images: message }));
        toast.error(message, { id: toastId });
      } else if (newReviews.some((review) => review.status === 'scan-unavailable')) {
        toast(t('report.imageReviewUnavailable'), { id: toastId });
      } else {
        toast.success(t('report.privacyReady'), { id: toastId });
      }
    } finally {
      if (scanId === privacyScanId.current) setIsPrivacyScanning(false);
    }
  };

  const applyPrivacyRedaction = async () => {
    const pending = imagePrivacyReviews.filter((review) => review.status === 'redaction-required');
    if (pending.length === 0) return;
    setIsRedacting(true);
    const toastId = toast.loading(t('report.privacyCopies'));
    try {
      const reviewByKey = new Map(imagePrivacyReviews.map((review) => [review.key, review]));
      const replacements = new Map();
      const rescans = new Map();
      for (const file of images) {
        const review = reviewByKey.get(imageFileKey(file));
        if (review?.status === 'redaction-required') {
          const replacement = await createPrivacySafeImage(file, review.regions);
          replacements.set(review.key, replacement);
          try {
            const response = await aiService.suggestDetailsFromImage(replacement);
            const result = response?.data || {};
            const remainingRegions = normalizeRedactionRegions(result.redactionRegions);
            const remainingWarnings = (result.privacyWarnings || []).filter(Boolean);
            rescans.set(review.key, {
              safe: remainingRegions.length === 0 && remainingWarnings.length === 0 && result.moderationDecision === 'allow',
              regions: remainingRegions,
              warnings: remainingWarnings.slice(0, 10),
            });
          } catch {
            rescans.set(review.key, { unavailable: true, regions: [], warnings: [t('report.redactionRescanUnavailable')] });
          }
        }
      }
      const nextImages = images.map((file) => replacements.get(imageFileKey(file)) || file);
      const nextReviews = imagePrivacyReviews.map((review) => {
        const replacement = replacements.get(review.key);
        const rescan = rescans.get(review.key);
        return replacement ? {
          ...review,
          key: imageFileKey(replacement),
          fileName: replacement.name,
          status: rescan?.unavailable ? 'scan-unavailable' : rescan?.safe ? 'redacted' : 'manual-review',
          regions: rescan?.regions || [],
          warnings: rescan?.warnings || [],
          rescannedAt: new Date().toISOString(),
        } : review;
      });
      setImages(nextImages);
      setImagePrivacyReviews(nextReviews);
      setErrors((current) => {
        const next = { ...current };
        delete next.images;
        return next;
      });
      const results = [...rescans.values()];
      if (results.some((entry) => entry.unavailable)) toast(t('report.imageReviewUnavailable'), { id: toastId });
      else if (results.some((entry) => !entry.safe)) toast(t('report.redactionNeedsReview'), { id: toastId });
      else toast.success(t('report.privacyRedacted'), { id: toastId });
    } catch (error) {
      const errorKey = {
        [IMAGE_REDACTION_ERROR_CODES.FILE_REQUIRED]: 'report.privacyFileRequired',
        [IMAGE_REDACTION_ERROR_CODES.DECODE_FAILED]: 'report.privacyDecodeFailed',
        [IMAGE_REDACTION_ERROR_CODES.INVALID_DIMENSIONS]: 'report.privacyInvalidDimensions',
        [IMAGE_REDACTION_ERROR_CODES.CANVAS_UNAVAILABLE]: 'report.privacyCanvasUnavailable',
        [IMAGE_REDACTION_ERROR_CODES.CREATE_FAILED]: 'report.privacyCreateFailed',
      }[error?.code] || 'report.privacyFailed';
      toast.error(t(errorKey), { id: toastId });
    } finally {
      setIsRedacting(false);
    }
  };

  const confirmManualPrivacyReview = (key) => {
    setImagePrivacyReviews((current) => current.map((review) => (
      review.key === key ? { ...review, status: 'manually-reviewed', confirmedAt: new Date().toISOString() } : review
    )));
    setErrors((current) => {
      const next = { ...current };
      delete next.images;
      return next;
    });
  };

  const validate = () => {
    const next = {};
    if (!form.itemName.trim()) next.itemName = t('report.itemRequired');
    const category = form.category.normalize('NFKC').trim();
    if (!category) next.category = t('report.categoryRequired');
    else if (category.length > 100) next.category = t('report.categoryTooLong');
    if (form.description.trim().length < 10) next.description = t('report.descriptionRequired');
    if (!form.location.trim()) next.location = t('report.locationRequired', { type: t(isLost ? 'report.lost' : 'report.found') });
    if (!form.date) next.date = t('report.dateRequired', { type: t(isLost ? 'report.lost' : 'report.found') });
    else if (Number.isNaN(new Date(form.date).getTime()) || new Date(form.date) > new Date()) next.date = t('report.dateFuture');
    const activeImageKeys = new Set(images.map(imageFileKey));
    const completedReviews = new Set(imagePrivacyReviews.filter((review) => (
      ['safe', 'redacted', 'manually-reviewed', 'scan-unavailable'].includes(review.status)
    )).map((review) => review.key));
    if (photoWorkPending) next.images = t('report.waitPrivacy');
    else if ([...activeImageKeys].some((key) => !completedReviews.has(key))) next.images = t('report.resolvePrivacy');
    return next;
  };

  const cancelReportAssessment = () => {
    assessmentRequest.current?.abort();
    assessmentRequest.current = null;
    setIsAssessing(false);
  };

  const runReportAssessment = async () => {
    const request = new window.AbortController();
    assessmentRequest.current = request;
    setIsAssessing(true);
    try {
      const result = await aiService.assessReportDraft({
        reportType: mode,
        itemName: form.itemName,
        category: form.category,
        description: form.description,
        brand: form.brand,
        model: form.model,
        colors: form.colors,
        material: form.material,
        uniqueFeatures: form.uniqueFeatures,
        tags: form.tags,
        location: form.location,
        date: form.date,
        hasImage: existingImages.length + images.length > 0,
        excludeItemId: isEdit ? itemId : undefined,
      }, request.signal);
      if (!request.signal.aborted) setReportAssessment(result);
    } catch {
      if (!request.signal.aborted) toast(t('report.preflightUnavailable'));
    } finally {
      if (assessmentRequest.current === request) {
        assessmentRequest.current = null;
        setIsAssessing(false);
      }
    }
  };

  const goToStep = (target, fieldToFocus = null) => {
    if (navigationBusy) return;
    if (fieldToFocus) setErrorField(fieldToFocus);
    if (target === step) return;
    cancelReportAssessment();
    setReportAssessment(null);
    setStep(target);
    if (!fieldToFocus) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      if (target === 4 && Object.keys(validate()).length === 0) void runReportAssessment();
    }
  };

  const goNext = (event) => {
    event.preventDefault();
    if (navigationBusy) return;
    const relevant = Object.fromEntries(Object.entries(validate()).filter(([field]) => fieldStep[field] === step));
    if (Object.keys(relevant).length) {
      setErrors((current) => ({ ...current, ...relevant }));
      toast.error(t('report.fixHighlighted'));
      return;
    }
    setErrors({});
    goToStep(step + 1);
  };

  const clearDraft = () => {
    setForm(isEdit && currentItem ? itemToForm(currentItem, isLost) : emptyForm);
    setImages([]);
    if (isEdit && currentItem) setExistingImages(Array.isArray(currentItem.images) ? currentItem.images : []);
    setDeletedImages([]);
    setAISuggestion(null);
    privacyScanId.current += 1;
    setIsPrivacyScanning(false);
    setImagePrivacyReviews([]);
    cancelReportAssessment();
    setReportAssessment(null);
    setErrors({});
    setStep(1);
    setDraftRestored(false);
    localStorage.removeItem(draftKey);
    setIsClearConfirmOpen(false);
    toast.success(t('report.draftCleared'));
  };

  const handleUploadProgress = (progressEvent) => {
    const progress = Number(progressEvent?.progress);
    if (Number.isFinite(progress)) {
      setUploadProgress(Math.max(0, Math.min(100, Math.round(progress * 100))));
      return;
    }
    const total = Number(progressEvent?.total);
    const loaded = Number(progressEvent?.loaded);
    if (Number.isFinite(total) && total > 0 && Number.isFinite(loaded)) {
      setUploadProgress(Math.max(0, Math.min(100, Math.round((loaded / total) * 100))));
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (step !== 4 || submitting.current) return;
    if (!navigator.onLine) {
      setIsOnline(false);
      toast.error(t('report.offlineSubmit'));
      return;
    }
    const allErrors = validate();
    cancelReportAssessment();
    if (Object.keys(allErrors).length > 0) {
      setErrors(allErrors);
      setStep(Math.min(...Object.keys(allErrors).map((field) => fieldStep[field] || 4)));
      toast.error(t('report.reviewErrors'));
      return;
    }
    submitting.current = true;
    setIsLoading(true);
    setUploadProgress(0);
    setErrors({});
    try {
      const data = new FormData();
      data.append('itemName', form.itemName.trim());
      data.append('category', form.category.trim());
      data.append('description', form.description.trim());
      data.append(isLost ? 'lostLocation' : 'foundLocation', form.location.trim());
      data.append(isLost ? 'lostDate' : 'foundDate', new Date(form.date).toISOString());
      if (!isLost) data.append('storedAt', form.storedAt.trim());
      data.append('contactPreference', form.contactPreference);
      data.append('contactVisibility', form.contactVisibility);
      for (const field of ['tags', 'brand', 'model', 'colors', 'material', 'uniqueFeatures']) data.append(field, form[field]);
      deletedImages.forEach((identifier) => data.append('deletedImages', identifier));
      images.forEach((image) => data.append('images', image));
      let savedReport;
      if (isEdit) {
        savedReport = await dispatch(isLost ? updateLostReport({ id: itemId, formData: data, onUploadProgress: handleUploadProgress }) : updateFoundReport({ id: itemId, formData: data, onUploadProgress: handleUploadProgress })).unwrap();
      } else {
        savedReport = await dispatch(isLost ? createNewLostReport({ formData: data, onUploadProgress: handleUploadProgress }) : createNewFoundReport({ formData: data, onUploadProgress: handleUploadProgress })).unwrap();
      }
      localStorage.removeItem(draftKey);
      toast.success(savedReport?.images?.some((image) => image.privacyStatus === 'pending_review')
        ? t('report.savedWithPendingPhoto')
        : t('report.success', { type: t(isLost ? 'report.lost' : 'report.found'), action: t(isEdit ? 'report.updated' : 'report.submitted') }));
      navigate(isLost ? '/dashboard/my-lost' : '/dashboard/my-found');
    } catch (error) {
      const fieldErrors = reportErrorsForForm(error, t('report.submitFailed', { action: t(isEdit ? 'report.update' : 'report.submit') }));
      setErrors(fieldErrors);
      setStep(Math.min(...Object.keys(fieldErrors).map((field) => fieldStep[field])));
      window.scrollTo({ top: 0, behavior: 'smooth' });
      toast.error(Object.values(fieldErrors)[0]);
    } finally {
      submitting.current = false;
      setIsLoading(false);
      setUploadProgress(null);
    }
  };

  const removeExistingImage = (image) => {
    const identifier = image?._id || image?.url || image;
    if (!identifier) return;
    setDeletedImages((current) => current.includes(identifier) ? current : [...current, identifier]);
    setExistingImages((current) => current.filter((candidate) => candidate !== image));
  };

  const handleProfileModalClose = () => {
    if (!user?.phone || !user?.studentId) {
      navigate('/dashboard');
      toast.error(t('report.completeProfile'));
    } else setIsProfileModalOpen(false);
  };

  const contactOptions = [
    { value: 'both', label: t('report.emailPhone') },
    { value: 'email', label: t('report.emailOnly') },
    { value: 'phone', label: t('report.phoneOnly') },
  ];
  const visibilityOptions = [
    { value: 'request_only', label: t('report.shareApproved') },
    { value: 'private', label: t('report.keepContactPrivate') },
  ];
  const incompleteSteps = new Set([...Object.keys(validate()), ...Object.keys(errors)].map((field) => fieldStep[field]));
  const hasPhoto = images.length > 0 || existingImages.length > 0;
  const errorEntries = Object.entries(errors).filter(([, message]) => Boolean(message));
  const firstErrorField = errorEntries.find(([field]) => field !== 'submit')?.[0] || 'submit';

  if (isEdit && !isInitialised && (!hasRequestedItem || itemLoading)) return <div className="py-16 text-center text-surface-600 dark:text-surface-300" role="status">{t('report.loading')}</div>;
  if (isEdit && !isInitialised && hasRequestedItem && !itemLoading && (!currentItem || currentItem._id !== itemId)) return <div className="py-16 text-center text-red-700 dark:text-red-300" role="alert">{t('report.loadFailed')}</div>;

  return (
    <div className="w-full space-y-6 animate-fade-in">
      <ProfileCompletionModal isOpen={isProfileModalOpen} onClose={handleProfileModalClose} onSuccess={() => setIsProfileModalOpen(false)} />

      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-2">
            {isLost ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-extrabold uppercase tracking-wide bg-rose-50 border border-rose-200/90 text-rose-700 dark:bg-rose-950/40 dark:border-rose-800/60 dark:text-rose-300 shadow-xs">
                <span className="h-2 w-2 rounded-full bg-rose-500 animate-pulse" />
                {t('report.lost')}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-extrabold uppercase tracking-wide bg-emerald-50 border border-emerald-200/90 text-emerald-700 dark:bg-emerald-950/40 dark:border-emerald-800/60 dark:text-emerald-300 shadow-xs">
                <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                {t('report.found')}
              </span>
            )}
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-surface-900 dark:text-white">{t('report.title', { action: t(isEdit ? 'report.edit' : 'report.create'), type: t(isLost ? 'report.lost' : 'report.found') })}</h1>
          <p className="mt-1 text-sm sm:text-base text-surface-600 dark:text-surface-300">{t('report.subtitle')}</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          className="text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:text-rose-400 dark:hover:bg-rose-950/40 dark:hover:text-rose-300 font-semibold text-xs sm:text-sm"
          onClick={() => setIsClearConfirmOpen(true)}
          disabled={navigationBusy}
        >
          {t('report.clearDraft')}
        </Button>
      </header>

      {draftRestored && (
        <div className="rounded-xl border border-blue-200 bg-blue-50/90 dark:border-blue-900/50 dark:bg-blue-950/30 p-2.5 sm:p-3 text-xs sm:text-sm text-blue-900 dark:text-blue-100 flex items-center justify-between gap-2 shadow-xs" role="status">
          <span>{t('report.draftRestored')}</span>
        </div>
      )}

      {!isOnline && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100" role="status">
          <WifiOff className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <div><strong>{t('report.offlineTitle')}</strong><p className="mt-1">{t('report.offlineDesc')}</p></div>
        </div>
      )}

      <nav aria-label={t('report.progress')} className="grid grid-cols-4 gap-1.5 sm:gap-3">
        {steps.map(({ id, label, icon: Icon }) => {
          const isCurrent = step === id;
          const isCompleted = id < 4 && !incompleteSteps.has(id) && (id !== 1 || hasPhoto);
          const isPhotoStepWithoutImage = id === 1 && !isCurrent && !hasPhoto;

          let stepClass = 'border-surface-200 bg-surface-50 text-surface-700 hover:border-primary-400 dark:border-surface-800 dark:bg-surface-900/40 dark:text-surface-300';
          if (isCurrent) {
            stepClass = 'border-primary-500 bg-primary-50 text-primary-800 dark:border-primary-500 dark:bg-primary-950/30 dark:text-primary-200 shadow-xs';
          } else if (isPhotoStepWithoutImage) {
            stepClass = 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-200';
          } else if (isCompleted) {
            stepClass = 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/20 dark:text-emerald-200';
          }

          return (
            <button
              key={id}
              type="button"
              onClick={() => goToStep(id)}
              disabled={navigationBusy}
              aria-current={isCurrent ? 'step' : undefined}
              className={`flex min-h-14 flex-col items-center justify-center gap-1 rounded-xl border px-1 py-2 text-center text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 disabled:opacity-60 sm:flex-row sm:justify-start sm:gap-2 sm:px-3 sm:text-left sm:text-sm ${stepClass}`}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                <span className="hidden sm:inline">{id}. </span>
                {label}
              </span>
            </button>
          );
        })}
      </nav>

      {errorEntries.length > 0 && (
        <section className="relative rounded-xl border border-red-300 bg-red-50 px-4 pb-3 pt-1 text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-100" role="alert" aria-labelledby="report-error-title">
          <h2 id="report-error-title" className="font-bold">
            <button
              type="button"
              className="flex min-h-11 w-full items-center gap-2 text-left after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-red-500"
              onClick={() => goToStep(fieldStep[firstErrorField], firstErrorField)}
              disabled={navigationBusy}
            >
              <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
              {t(firstErrorField === 'submit' ? 'report.submissionIssue' : 'report.fixFields')}
            </button>
          </h2>
          <ul className="space-y-1 text-sm">
            {errorEntries.map(([field, message]) => (
              <li key={field}>
                <button
                  type="button"
                  className="relative z-10 flex min-h-11 w-full items-center justify-between gap-2 rounded-lg text-left underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                  onClick={() => goToStep(fieldStep[field], field)}
                  disabled={navigationBusy}
                >
                  {message} <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <form ref={reportForm} onSubmit={handleSubmit} className={`rounded-2xl border border-surface-200 bg-white p-4 shadow-lg dark:border-surface-800 dark:bg-surface-900 sm:p-7 border-t-4 ${isLost ? '!border-t-rose-500' : '!border-t-emerald-500'}`}>
        {step === 1 && (
          <section data-report-step tabIndex={-1} className="space-y-5" aria-labelledby="photo-step-title">
            <div><h2 id="photo-step-title" className="text-xl font-bold">{t('report.photoTitle')}</h2><p className="mt-1 text-sm text-surface-500">{t('report.photoDesc')}</p></div>
            {existingImages.length > 0 && (
              <div>
                <h3 className="mb-2 text-sm font-semibold text-surface-700 dark:text-surface-200">{t('report.existingImages')}</h3>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  {existingImages.map((image, index) => (
                    <div key={image._id || image.url || index} className="relative overflow-hidden rounded-xl border border-surface-200 dark:border-surface-700">
                      {image.url ? (
                        <img src={image.url} alt={t('report.existingAlt', { index: index + 1 })} className="h-32 w-full object-cover" />
                      ) : (
                        <p className="flex h-32 items-center p-3 pr-12 text-sm">{t(image.privacyStatus === 'pending_review' ? 'report.photoPending' : 'report.photoNeedsReplacement')}</p>
                      )}
                      <button type="button" onClick={() => removeExistingImage(image)} className="absolute right-2 top-2 inline-flex min-h-11 min-w-11 items-center justify-center rounded-full bg-black/75 text-white" aria-label={t('report.removeExisting', { index: index + 1 })}>
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div id="report-image-upload" tabIndex={-1} className="rounded-xl focus:ring-2 focus:ring-red-500">
              <ImageUpload images={images} onChange={handleImageChange} onPreparingChange={setIsPreparingPhoto} disabled={isPrivacyScanning || isRedacting} maxFiles={Math.max(0, 5 - existingImages.length)} />
            </div>
            {hasUnavailableReview && (
              <div className="mt-3 space-y-2" role="status">
                <p className="text-sm">{t('report.imageReviewUnavailable')}</p>
                <Button type="button" data-report-photo-correction variant="outline" onClick={() => handleImageChange(images)} disabled={photoWorkPending}>
                  {t('report.retryPhotoReview')}
                </Button>
              </div>
            )}
            <ImagePrivacyReview
              reviews={imagePrivacyReviews}
              isScanning={isPrivacyScanning}
              isRedacting={isRedacting}
              onRedactRequired={applyPrivacyRedaction}
              onConfirmManualReview={confirmManualPrivacyReview}
            />
            <AISuggestionReview suggestion={aiSuggestion} onApplyField={applySuggestionField} onApplyAll={applyAllSuggestions} onDismiss={() => setAISuggestion(null)} />
          </section>
        )}

        {step === 2 && (
          <section data-report-step tabIndex={-1} className="space-y-5" aria-labelledby="details-step-title">
            <div><h2 id="details-step-title" className="text-xl font-bold">{t('report.detailsTitle')}</h2><p className="mt-1 text-sm text-surface-500">{t('report.detailsDesc')}</p></div>
            <div className="grid gap-5 sm:grid-cols-2">
              <Input label={t('report.itemName')} name="itemName" value={form.itemName} onChange={(event) => update('itemName', event.target.value)} error={errors.itemName} required />
              <CreatableCategorySelect
                label={t('report.itemCategory')}
                name="category"
                options={categoryOptions}
                value={form.category}
                onChange={(event) => update('category', event.target.value.trim())}
                error={errors.category}
                required
              />
            </div>
            <Textarea label={t('report.description')} name="description" value={form.description} onChange={(event) => update('description', event.target.value)} error={errors.description} required helperText={t('report.descriptionHelp', { count: form.description.length })} placeholder={t('report.descriptionPlaceholder')} />
            <ItemAttributeFields
              values={{ brand: form.brand, model: form.model, colors: form.colors, material: form.material, uniqueFeatures: form.uniqueFeatures }}
              setters={{ setBrand: (value) => update('brand', value), setModel: (value) => update('model', value), setColors: (value) => update('colors', value), setMaterial: (value) => update('material', value), setUniqueFeatures: (value) => update('uniqueFeatures', value) }}
              errors={errors}
            />
            <Input label={t('report.searchTags')} name="tags" value={form.tags} onChange={(event) => update('tags', event.target.value)} error={errors.tags} helperText={t('report.searchTagsHelp')} />
          </section>
        )}

        {step === 3 && (
          <section data-report-step tabIndex={-1} className="space-y-5" aria-labelledby="location-step-title">
            <div><h2 id="location-step-title" className="text-xl font-bold">{t('report.locationTitle')}</h2><p className="mt-1 text-sm text-surface-500">{t('report.locationDesc')}</p></div>
            <LocationAssistant label={t(isLost ? 'report.lastSeen' : 'report.foundLocation')} name="location" value={form.location} onChange={(event) => update('location', event.target.value)} error={errors.location} required placeholder={t(isLost ? 'report.lostPlaceholder' : 'report.foundPlaceholder')} />
            <Input label={t(isLost ? 'report.lostDate' : 'report.foundDate')} name="date" type="datetime-local" value={form.date} onChange={(event) => update('date', event.target.value)} error={errors.date} required />
            {!isLost && <Input label={t('report.storedAt')} name="storedAt" value={form.storedAt} onChange={(event) => update('storedAt', event.target.value)} error={errors.storedAt} placeholder={t('report.storedPlaceholder')} helperText={t('report.storedHelp')} />}
          </section>
        )}

        {step === 4 && (
          <section data-report-step tabIndex={-1} className="space-y-5" aria-labelledby="review-step-title">
            <div><h2 id="review-step-title" className="text-xl font-bold">{t('report.reviewTitle')}</h2><p className="mt-1 text-sm text-surface-500">{t('report.reviewDesc')}</p></div>
            <div className="grid gap-5 sm:grid-cols-2">
              <Select label={t('report.contactChannel')} name="contactPreference" value={form.contactPreference || 'both'} onChange={(event) => update('contactPreference', event.target.value)} options={contactOptions} error={errors.contactPreference} placeholder="" />
              <Select
                label={t('report.contactVisibility')}
                name="contactVisibility"
                value={form.contactVisibility}
                onChange={(event) => update('contactVisibility', event.target.value)}
                options={visibilityOptions}
                error={errors.contactVisibility}
                helperText={form.contactVisibility === 'private' ? t('report.privateContactHelp') : ''}
                placeholder=""
              />
            </div>
            <div className="rounded-2xl border border-surface-200 bg-surface-50 p-4 dark:border-surface-800 dark:bg-surface-950/40">
              <h3 className="font-bold text-surface-900 dark:text-white">{t('report.preview')}</h3>
              <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
                <div><dt className="text-surface-500">{t('report.item')}</dt><dd className="font-semibold">{form.itemName || t('report.notProvided')}</dd></div>
                <div><dt className="text-surface-500">{t('report.category')}</dt><dd className="font-semibold">{form.category || t('report.notProvided')}</dd></div>
                <div><dt className="text-surface-500">{t('report.location')}</dt><dd className="font-semibold">{form.location || t('report.notProvided')}</dd></div>
                <div><dt className="text-surface-500">{t('report.date')}</dt><dd className="font-semibold">{form.date ? new Date(form.date).toLocaleString(locale) : t('report.notProvided')}</dd></div>
                <div className="sm:col-span-2"><dt className="text-surface-500">{t('report.description')}</dt><dd className="whitespace-pre-wrap">{form.description || t('report.notProvided')}</dd></div>
                <div className="sm:col-span-2"><dt className="text-surface-500">{t('report.identification')}</dt><dd>{[form.brand, form.model, form.colors, form.material, form.uniqueFeatures].filter(Boolean).join(' · ') || t('report.noOptional')}</dd></div>
              </dl>
            </div>
            <section className="rounded-2xl border border-primary-200 bg-primary-50/60 p-4 dark:border-primary-900/50 dark:bg-primary-950/20" aria-labelledby="report-quality-title">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div><h3 id="report-quality-title" className="font-bold text-surface-900 dark:text-white">{t('report.qualityTitle')}</h3><p className="mt-1 text-xs text-surface-600 dark:text-surface-300">{t('report.qualityDesc')}</p></div>
                {isAssessing ? <span role="status" className="text-sm font-semibold">{t('report.assessing')}</span> : reportAssessment?.quality && <span className="rounded-full bg-white px-3 py-1 text-sm font-extrabold shadow-sm dark:bg-surface-900">{reportAssessment.quality.score}% · {reportAssessment.quality.level}</span>}
              </div>
              {reportAssessment?.quality?.suggestions?.length > 0 && <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">{reportAssessment.quality.suggestions.map((suggestion) => <li key={suggestion}>{suggestion}</li>)}</ul>}
              {reportAssessment?.duplicateCandidates?.length > 0 && (
                <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 dark:border-amber-900/50 dark:bg-amber-950/30">
                  <p className="font-bold text-amber-900 dark:text-amber-100">{t('report.duplicatesTitle')}</p>
                  <p className="mt-1 text-xs text-amber-800 dark:text-amber-200">{t('report.duplicatesDesc')}</p>
                  <div className="mt-2 space-y-2">{reportAssessment.duplicateCandidates.map((candidate) => (
                    <button key={candidate.itemId} type="button" onClick={() => navigate(`/dashboard/edit-${isLost ? 'lost' : 'found'}/${candidate.itemId}`)} className="flex min-h-11 w-full items-center justify-between rounded-lg border border-amber-200 bg-white px-3 py-2 text-left text-sm dark:border-amber-900/60 dark:bg-surface-900">
                      <span><strong>{candidate.itemName}</strong><span className="block text-xs text-surface-500">{candidate.reasons.join(' · ') || t('report.similarDetails')}</span></span><span className="font-bold">{candidate.score}%</span>
                    </button>
                  ))}</div>
                </div>
              )}
            </section>
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-100">
              {t('report.privacyWarning')}
            </div>
          </section>
        )}

        {isLoading && uploadProgress !== null && (
          <div className="mt-7" role="status" aria-live="polite">
            <div className="flex items-center justify-between text-sm"><span className="font-semibold">{t('report.uploading')}</span><span>{uploadProgress}%</span></div>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-200 dark:bg-surface-700" role="progressbar" aria-label={t('report.uploadProgress')} aria-valuemin="0" aria-valuemax="100" aria-valuenow={uploadProgress}>
              <div className="h-full rounded-full bg-primary-600 transition-[width]" style={{ width: `${uploadProgress}%` }} />
            </div>
          </div>
        )}

        <div className="mt-7 flex flex-wrap items-center justify-between gap-3 border-t border-surface-200 pt-5 dark:border-surface-800">
          <Button type="button" variant="outline" onClick={() => goToStep(step - 1)} disabled={step === 1 || navigationBusy} icon={<ChevronLeft className="h-4 w-4" />}>{t('report.back')}</Button>
          {step < 4 ? (
            <Button
              key="continue"
              type="button"
              onClick={goNext}
              disabled={navigationBusy}
              className={isLost ? '!bg-rose-600 hover:!bg-rose-700 !text-white' : '!bg-emerald-600 hover:!bg-emerald-700 !text-white'}
            >
              {t('report.continue')} <ChevronRight className="h-4 w-4" />
            </Button>
          ) : (
            <Button
              key="submit"
              id="report-submit"
              type="submit"
              variant="success"
              isLoading={isLoading}
              disabled={!isOnline}
              className={isLost ? '!bg-rose-600 hover:!bg-rose-700 !text-white' : '!bg-emerald-600 hover:!bg-emerald-700 !text-white'}
              icon={<Check className="h-4 w-4" />}
            >
              {t(isEdit ? 'report.saveChanges' : 'report.submitReport')}
            </Button>
          )}
        </div>
      </form>

      <ConfirmDialog isOpen={isClearConfirmOpen} onClose={() => setIsClearConfirmOpen(false)} onConfirm={clearDraft} title={t('report.clearTitle')} message={t(isEdit ? 'report.clearEditMessage' : 'report.clearCreateMessage')} confirmText={t('report.clearDraft')} />
    </div>
  );
};

export default ReportItemWizard;
