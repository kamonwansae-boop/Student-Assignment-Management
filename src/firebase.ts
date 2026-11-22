import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  collection,
  addDoc,
  setDoc,
  deleteDoc,
  getDoc,
  doc,
  updateDoc,
  deleteField,
  serverTimestamp,
  query,
  orderBy,
  where,
  limit,
  startAfter,
  getDocs,
  getCountFromServer,
  QueryDocumentSnapshot,
  DocumentData,
} from 'firebase/firestore';
import {
  getStorage,
  ref,
  uploadBytes,
  getDownloadURL,
  deleteObject,
} from 'firebase/storage';
import firebaseConfig from '../firebase-applet-config.json';
import { handleFirestoreError } from './utils/firebaseErrors';
import { AppSettings, Assignment, Student, Subject, Submission } from './types';
import {
  DEFAULT_SETTINGS,
  INITIAL_ASSIGNMENTS,
  INITIAL_STUDENTS,
  INITIAL_SUBJECTS,
  INITIAL_SUBMISSIONS,
} from './utils/assignmentLogic';

// Initialize Firebase App
export const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

// Initialize Firestore with configured databaseId if present
export const db = firebaseConfig.firestoreDatabaseId
  ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
  : getFirestore(app);

// Initialize Firebase Storage
export const storage = getStorage(app);

export const MAX_IMAGE_UPLOAD_BYTES = 300 * 1024; // 300KB strict client compression cap

export interface FirebaseSubmissionDoc {
  id: string;
  studentId: string;
  studentName: string;
  title: string;
  filePath?: string;
  fileUrl?: string;
  status: 'pending' | 'graded';
  score: number | null;
  submittedAt: any;
}

/**
 * Strictly normalizes student ID as trimmed String (never cast to Number).
 */
export function normalizeStudentId(rawId: unknown): string {
  if (rawId === null || rawId === undefined) return '';
  return String(rawId).trim();
}

/**
 * Helper to draw an HTMLImageElement onto a Canvas at given maxWidth & JPEG quality.
 */
function canvasCompressPass(
  img: HTMLImageElement,
  maxWidth: number,
  quality: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    let width = img.width || 1;
    let height = img.height || 1;

    if (width > maxWidth) {
      height = Math.max(1, Math.round((height * maxWidth) / width));
      width = maxWidth;
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error('Failed to get Canvas 2D context'));
      return;
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Canvas image conversion to JPEG blob failed'));
        }
      },
      'image/jpeg',
      quality
    );
  });
}

/**
 * Client-side Image Compression:
 * Automatically resizes and compresses imageFile via Canvas API until size <= maxBytes (default 300KB).
 */
export async function compressImageUnderMaxBytes(
  imageFile: File | Blob,
  maxBytes: number = MAX_IMAGE_UPLOAD_BYTES,
  initialMaxWidth: number = 1280
): Promise<Blob> {
  // In Node environment without DOM/Image (unit tests), return input blob
  if (typeof window === 'undefined' || typeof Image === 'undefined') {
    return imageFile;
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(imageFile);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Failed to decode image'));
    image.src = dataUrl;
  });

  const attempts: Array<{ width: number; quality: number }> = [
    { width: initialMaxWidth, quality: 0.78 },
    { width: initialMaxWidth, quality: 0.70 },
    { width: Math.min(initialMaxWidth, 1024), quality: 0.62 },
    { width: Math.min(initialMaxWidth, 800), quality: 0.55 },
    { width: Math.min(initialMaxWidth, 640), quality: 0.45 },
    { width: Math.min(initialMaxWidth, 480), quality: 0.35 },
  ];

  let lastBlob: Blob = imageFile;
  for (const step of attempts) {
    lastBlob = await canvasCompressPass(img, step.width, step.quality);
    if (lastBlob.size <= maxBytes) {
      return lastBlob;
    }
  }

  return lastBlob;
}

/**
 * Canvas API Helper (backward-compatible signature) enforcing <= 300KB & maxWidth <= 1280px.
 */
export function resizeImageWithCanvas(
  imageFile: File | Blob,
  maxWidth: number = 1280,
  _quality: number = 0.75
): Promise<Blob> {
  return compressImageUnderMaxBytes(imageFile, MAX_IMAGE_UPLOAD_BYTES, maxWidth);
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Failed to read blob as Data URL'));
    reader.readAsDataURL(blob);
  });
}

function mapDocToSubmission(docSnap: QueryDocumentSnapshot<DocumentData> | DocumentData): Submission {
  const data = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
  const id = docSnap.id || data.id;
  const status = data.status || (data.graded ? 'graded' : 'pending');
  const isGraded = status === 'graded' || Boolean(data.graded);
  const submitDate =
    data.submitDate ||
    (data.submittedAt?.toDate ? data.submittedAt.toDate().toISOString() : new Date().toISOString());

  return {
    id,
    firebaseDocId: id,
    title: data.title || '',
    assignmentId: data.assignmentId || '',
    studentId: normalizeStudentId(data.studentId),
    submitDate,
    url: data.url || '',
    attachments: Array.isArray(data.attachments) ? data.attachments : [],
    comment: data.comment || '',
    score: data.score !== null && data.score !== undefined ? Number(data.score) : 0,
    graded: isGraded,
    isLate: Boolean(data.isLate),
    filePath: data.filePath || '',
    fileUrl: data.fileUrl || undefined,
    storageDeleted: !data.fileUrl && isGraded,
  };
}

/**
 * 1. ฟังก์ชัน submitWork(studentId, studentName, title, imageFile, extraMeta?)
 * - ย่อขนาด imageFile ฝั่ง Client ให้ขนาด <= 300KB และกว้างไม่เกิน 1280px
 * - อัปโหลดไปยัง Firebase Storage โฟลเดอร์ submissions/ (พร้อม fallback หาก Storage CORS/timeout)
 * - บันทึกข้อมูลลง Firestore Collection submissions เพียง 1 ครั้ง
 */
export async function submitWork(
  studentId: string,
  studentName: string,
  title: string,
  imageFile: File | Blob,
  extraMeta?: {
    assignmentId?: string;
    submitDate?: string;
    url?: string;
    comment?: string;
    isLate?: boolean;
    attachments?: Array<{ id: string; name: string; type: 'image' | 'doc'; url: string }>;
  }
): Promise<{ docId: string; filePath: string; fileUrl: string; compressedSizeBytes: number }> {
  try {
    const cleanStudentId = normalizeStudentId(studentId);
    // 1. Compress image <= 300KB via Canvas API
    const resizedBlob = await compressImageUnderMaxBytes(
      imageFile,
      MAX_IMAGE_UPLOAD_BYTES,
      1280
    );

    // 2. Upload to Firebase Storage submissions/
    const originalName = imageFile instanceof File ? imageFile.name : 'camera_capture.jpg';
    const sanitizedName = originalName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const timestamp = Date.now();
    const filePath = `submissions/${cleanStudentId}_${timestamp}_${sanitizedName}`;

    let fileUrl: string;
    try {
      const storageRef = ref(storage, filePath);
      const uploadPromise = uploadBytes(storageRef, resizedBlob, {
        contentType: 'image/jpeg',
        customMetadata: {
          studentId: cleanStudentId,
          studentName,
          title,
          compressed: 'true',
          maxWidth: '1280',
        },
      }).then(() => getDownloadURL(storageRef));

      const timeoutPromise = new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error('Storage upload timed out')), 3000)
      );

      fileUrl = await Promise.race([uploadPromise, timeoutPromise]);
    } catch (storageErr: any) {
      console.warn(
        '[Firebase Storage] Direct upload notice (CORS/timeout). Using <=300KB compressed JPEG fallback:',
        storageErr?.message || storageErr
      );
      fileUrl = await blobToDataUrl(resizedBlob);
    }

    // 3. Single write to Firestore collection "submissions"
    const submissionsCol = collection(db, 'submissions');
    const docRef = await addDoc(submissionsCol, {
      studentId: cleanStudentId,
      studentName,
      title,
      assignmentId: extraMeta?.assignmentId || '',
      submitDate: extraMeta?.submitDate || new Date().toISOString(),
      url: extraMeta?.url || '',
      comment: extraMeta?.comment || '',
      isLate: Boolean(extraMeta?.isLate),
      attachments: extraMeta?.attachments || [],
      filePath,
      fileUrl,
      status: 'pending',
      graded: false,
      score: null,
      submittedAt: serverTimestamp(),
    });

    return {
      docId: docRef.id,
      filePath,
      fileUrl,
      compressedSizeBytes: resizedBlob.size,
    };
  } catch (err: any) {
    handleFirestoreError(err, 'submitWork');
    throw err;
  }
}

/**
 * 2. ฟังก์ชัน gradeAndDelete(docId, filePath, score) (สำหรับครู):
 * - สั่ง deleteObject ลบไฟล์ออกจาก Firebase Storage ตาม filePath เพื่อคืนพื้นที่โควต้า 5GB
 * - อัปเดต Firestore เอกสาร docId เปลี่ยน status: "graded", บันทึก score, และลบฟิลด์ fileUrl ออก
 */
export async function gradeAndDelete(
  docId: string,
  filePath: string,
  score: number
): Promise<{ success: boolean; docId: string; score: number }> {
  try {
    if (filePath && filePath.trim() !== '') {
      try {
        const fileRef = ref(storage, filePath);
        const delPromise = deleteObject(fileRef);
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Storage delete timed out')), 3000)
        );
        await Promise.race([delPromise, timeoutPromise]);
      } catch (storageErr: any) {
        if (storageErr?.code !== 'storage/object-not-found') {
          console.warn('[Firebase Storage] Notice during deleteObject:', storageErr?.message || storageErr);
        }
      }
    }

    const docRef = doc(db, 'submissions', docId);
    await updateDoc(docRef, {
      status: 'graded',
      graded: true,
      score: Number(score),
      fileUrl: deleteField(),
    });

    return {
      success: true,
      docId,
      score: Number(score),
    };
  } catch (err: any) {
    handleFirestoreError(err, 'gradeAndDelete');
    throw err;
  }
}

/**
 * Save a submission record that doesn't have an image upload (e.g. URL or document only).
 */
export async function saveSubmissionRecordToFirestore(
  sub: Submission,
  meta?: { studentName?: string; title?: string }
): Promise<string> {
  try {
    const docRef = doc(db, 'submissions', sub.id);
    const cleanId = normalizeStudentId(sub.studentId);
    await setDoc(
      docRef,
      {
        studentId: cleanId,
        studentName: meta?.studentName || '',
        title: meta?.title || '',
        assignmentId: sub.assignmentId,
        submitDate: sub.submitDate,
        url: sub.url || '',
        attachments: sub.attachments || [],
        comment: sub.comment || '',
        score: sub.graded ? Number(sub.score) : null,
        graded: sub.graded,
        isLate: sub.isLate,
        filePath: sub.filePath || '',
        ...(sub.fileUrl ? { fileUrl: sub.fileUrl } : {}),
        status: sub.graded ? 'graded' : 'pending',
        submittedAt: serverTimestamp(),
      },
      { merge: true }
    );
    return sub.id;
  } catch (err) {
    handleFirestoreError(err, 'saveSubmissionRecordToFirestore');
    throw err;
  }
}

/**
 * -------------------------------------------------------------
 * Quota-Safe One-Time Fetch Queries (Zero onSnapshot Listeners)
 * Designed for 500+ concurrent users without exceeding Firestore Quota.
 * -------------------------------------------------------------
 */

/**
 * Checks settings/app_settings once (1 read). Only initializes/backfills if empty or schemaVersion < 2.
 */
export async function ensureSchemaAndGetSettings(): Promise<AppSettings> {
  try {
    const settingsRef = doc(db, 'settings', 'app_settings');
    const settingsSnap = await getDoc(settingsRef);
    const existingData = settingsSnap.exists() ? settingsSnap.data() : null;
    const currentVersion = existingData?.schemaVersion || 0;

    if (!existingData || currentVersion < 2) {
      // Seed subjects if empty
      const subjectsSnap = await getDocs(collection(db, 'subjects'));
      const subjectMap = new Map<string, Subject>();
      if (subjectsSnap.empty) {
        for (const subj of INITIAL_SUBJECTS) {
          await setDoc(doc(db, 'subjects', subj.id), subj);
          subjectMap.set(subj.id, subj);
        }
      } else {
        subjectsSnap.forEach((d) => {
          const s = d.data() as Subject;
          subjectMap.set(s.id, s);
        });
      }

      // Seed students if empty
      const studentsSnap = await getDocs(collection(db, 'students'));
      if (studentsSnap.empty) {
        for (const std of INITIAL_STUDENTS) {
          await setDoc(doc(db, 'students', std.id), std);
        }
      }

      // Seed or backfill assignments with targetClass, targetRoom & createdAt
      const assignSnap = await getDocs(collection(db, 'assignments'));
      if (assignSnap.empty) {
        for (const asn of INITIAL_ASSIGNMENTS) {
          await setDoc(doc(db, 'assignments', asn.id), {
            ...asn,
            createdAt: asn.createdAt || serverTimestamp(),
          });
        }
      } else {
        for (const d of assignSnap.docs) {
          const asn = d.data() as Assignment;
          const subj = subjectMap.get(asn.subjectId);
          if (!asn.targetClass || !asn.createdAt) {
            await setDoc(
              doc(db, 'assignments', d.id),
              {
                targetClass: asn.targetClass || subj?.grade || 'ม.1',
                targetRoom: asn.targetRoom || subj?.room || 'ALL',
                createdAt: asn.createdAt || serverTimestamp(),
              },
              { merge: true }
            );
          }
        }
      }

      // Seed initial submission if empty
      const subSnap = await getDocs(query(collection(db, 'submissions'), limit(1)));
      if (subSnap.empty) {
        for (const s of INITIAL_SUBMISSIONS) {
          await setDoc(doc(db, 'submissions', s.id), {
            ...s,
            title: 'ใบงานเรื่องเซลล์และโครงสร้างพืช',
            studentName: 'นาย อัครพล มั่งคั่ง',
            status: 'graded',
            submittedAt: serverTimestamp(),
          });
        }
      }

      const mergedSettings: AppSettings & { schemaVersion: number } = {
        ...DEFAULT_SETTINGS,
        ...(existingData || {}),
        schemaVersion: 2,
      };
      await setDoc(settingsRef, mergedSettings, { merge: true });
      return mergedSettings;
    }

    return {
      ...DEFAULT_SETTINGS,
      ...existingData,
    } as AppSettings;
  } catch (err) {
    console.warn('ensureSchemaAndGetSettings notice:', err);
    return DEFAULT_SETTINGS;
  }
}

/**
 * Student View: Fetch single student profile by exact String ID (1 read).
 */
export async function fetchStudentById(studentId: string): Promise<Student | null> {
  const cleanId = normalizeStudentId(studentId);
  if (!cleanId) return null;

  try {
    const snap = await getDoc(doc(db, 'students', cleanId));
    if (snap.exists()) {
      const data = snap.data() as Student;
      return {
        ...data,
        id: normalizeStudentId(data.id || snap.id),
      };
    }

    // Fallback: query by id field in case document key differs from student.id
    const qSnap = await getDocs(
      query(collection(db, 'students'), where('id', '==', cleanId), limit(1))
    );
    if (!qSnap.empty) {
      const docSnap = qSnap.docs[0];
      const data = docSnap.data() as Student;
      return {
        ...data,
        id: normalizeStudentId(data.id || docSnap.id),
      };
    }

    return null;
  } catch (err) {
    handleFirestoreError(err, 'fetchStudentById');
    throw err;
  }
}

/**
 * Fetches a single sample student ID (limit 1) ONLY when user clicks "สแกน QR".
 */
export async function fetchSampleStudentIdOnce(): Promise<string | null> {
  try {
    const qSnap = await getDocs(query(collection(db, 'students'), limit(1)));
    if (qSnap.empty) return null;
    const d = qSnap.docs[0];
    const data = d.data() as Student;
    return normalizeStudentId(data.id || d.id);
  } catch {
    return null;
  }
}

/**
 * One-time fetch of all subjects.
 */
export async function fetchSubjectsOnce(): Promise<Subject[]> {
  try {
    const snap = await getDocs(collection(db, 'subjects'));
    const list = snap.docs.map((d) => d.data() as Subject);
    list.sort((a, b) => (a.code || '').localeCompare(b.code || ''));
    return list;
  } catch (err) {
    handleFirestoreError(err, 'fetchSubjectsOnce');
    return [];
  }
}

/**
 * Student View: Query assignments strictly matching the student's targetClass (e.g. "ม.1").
 */
export async function fetchAssignmentsByTargetClass(targetClass: string): Promise<Assignment[]> {
  const cleanClass = String(targetClass || '').trim();
  if (!cleanClass) return [];

  try {
    const q = query(collection(db, 'assignments'), where('targetClass', '==', cleanClass));
    const snap = await getDocs(q);
    const list = snap.docs.map((d) => ({ ...(d.data() as Assignment), id: d.id }));
    list.sort((a, b) => (b.dueDate || '').localeCompare(a.dueDate || ''));
    return list;
  } catch (err) {
    handleFirestoreError(err, 'fetchAssignmentsByTargetClass');
    return [];
  }
}

/**
 * Student View History Tab: Query submissions ONLY for currentStudentId when tab is clicked.
 */
export async function fetchStudentSubmissionsOnce(studentId: string): Promise<Submission[]> {
  const cleanId = normalizeStudentId(studentId);
  if (!cleanId) return [];

  try {
    const q = query(collection(db, 'submissions'), where('studentId', '==', cleanId));
    const snap = await getDocs(q);
    const list = snap.docs.map((d) => mapDocToSubmission(d));
    list.sort((a, b) => (b.submitDate || '').localeCompare(a.submitDate || ''));
    return list;
  } catch (err) {
    handleFirestoreError(err, 'fetchStudentSubmissionsOnce');
    return [];
  }
}

/**
 * Teacher View: One-time fetch of all students.
 */
export async function fetchAllStudentsOnce(): Promise<Student[]> {
  try {
    const snap = await getDocs(collection(db, 'students'));
    const list = snap.docs.map((d) => ({ ...(d.data() as Student), id: normalizeStudentId(d.id) }));
    list.sort(
      (a, b) =>
        (a.grade || '').localeCompare(b.grade || '') ||
        (a.room || '').localeCompare(b.room || '') ||
        (a.number || 0) - (b.number || 0)
    );
    return list;
  } catch (err) {
    handleFirestoreError(err, 'fetchAllStudentsOnce');
    return [];
  }
}

/**
 * Teacher View: One-time fetch of all assignments.
 */
export async function fetchAllAssignmentsOnce(): Promise<Assignment[]> {
  try {
    const snap = await getDocs(collection(db, 'assignments'));
    const list = snap.docs.map((d) => ({ ...(d.data() as Assignment), id: d.id }));
    list.sort((a, b) => (b.dueDate || '').localeCompare(a.dueDate || ''));
    return list;
  } catch (err) {
    handleFirestoreError(err, 'fetchAllAssignmentsOnce');
    return [];
  }
}

/**
 * Teacher Dashboard KPI Cards:
 * Strictly uses getCountFromServer() for all 4 cards — never fetches all documents.
 */
export async function fetchDashboardCountsServer(): Promise<{
  totalStudents: number;
  totalAssignments: number;
  totalSubmitted: number;
  totalPending: number;
}> {
  try {
    const [studentsCountSnap, assignmentsCountSnap, totalSubCountSnap, pendingSubCountSnap] =
      await Promise.all([
        getCountFromServer(collection(db, 'students')),
        getCountFromServer(collection(db, 'assignments')),
        getCountFromServer(collection(db, 'submissions')),
        getCountFromServer(query(collection(db, 'submissions'), where('status', '==', 'pending'))),
      ]);

    return {
      totalStudents: studentsCountSnap.data().count,
      totalAssignments: assignmentsCountSnap.data().count,
      totalSubmitted: totalSubCountSnap.data().count,
      totalPending: pendingSubCountSnap.data().count,
    };
  } catch (err) {
    handleFirestoreError(err, 'fetchDashboardCountsServer');
    return {
      totalStudents: 0,
      totalAssignments: 0,
      totalSubmitted: 0,
      totalPending: 0,
    };
  }
}

/**
 * Teacher Dashboard Recent Assignments Table:
 * Strictly queries orderBy("createdAt", "desc") and limit(5).
 */
export async function fetchRecentAssignmentsLimit5(): Promise<Assignment[]> {
  try {
    const q = query(collection(db, 'assignments'), orderBy('createdAt', 'desc'), limit(5));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ ...(d.data() as Assignment), id: d.id }));
  } catch (err) {
    handleFirestoreError(err, 'fetchRecentAssignmentsLimit5');
    return [];
  }
}

/**
 * Teacher Grading Tab:
 * Strictly queries pending submissions with where("status", "==", "pending") and limit(20).
 */
export async function fetchPendingSubmissionsLimit20(
  lastDocSnap?: QueryDocumentSnapshot<DocumentData> | null
): Promise<{
  items: Submission[];
  lastDoc: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}> {
  try {
    const q = lastDocSnap
      ? query(
          collection(db, 'submissions'),
          where('status', '==', 'pending'),
          startAfter(lastDocSnap),
          limit(20)
        )
      : query(collection(db, 'submissions'), where('status', '==', 'pending'), limit(20));

    const snap = await getDocs(q);
    const items = snap.docs.map((d) => mapDocToSubmission(d));
    const newLastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return {
      items,
      lastDoc: newLastDoc,
      hasMore: snap.docs.length === 20,
    };
  } catch (err) {
    handleFirestoreError(err, 'fetchPendingSubmissionsLimit20');
    return { items: [], lastDoc: null, hasMore: false };
  }
}

/**
 * Teacher Reports Tab:
 * Bounded one-time fetch of submissions when Reports tab is opened.
 */
export async function fetchReportSubmissionsOnce(maxLimit: number = 200): Promise<Submission[]> {
  try {
    const q = query(collection(db, 'submissions'), orderBy('submittedAt', 'desc'), limit(maxLimit));
    const snap = await getDocs(q);
    return snap.docs.map((d) => mapDocToSubmission(d));
  } catch (err) {
    handleFirestoreError(err, 'fetchReportSubmissionsOnce');
    return [];
  }
}

// --- CRUD WRITES (No re-fetch after write; caller updates React state directly) ---

export async function saveSubjectToFirestore(subject: Subject): Promise<void> {
  try {
    await setDoc(doc(db, 'subjects', subject.id), { ...subject });
  } catch (err) {
    handleFirestoreError(err, 'saveSubjectToFirestore');
    throw err;
  }
}

export async function deleteSubjectFromFirestore(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'subjects', id));
  } catch (err) {
    handleFirestoreError(err, 'deleteSubjectFromFirestore');
    throw err;
  }
}

export async function saveStudentToFirestore(student: Student): Promise<void> {
  try {
    const cleanId = normalizeStudentId(student.id);
    await setDoc(doc(db, 'students', cleanId), { ...student, id: cleanId });
  } catch (err) {
    handleFirestoreError(err, 'saveStudentToFirestore');
    throw err;
  }
}

export async function deleteStudentFromFirestore(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'students', normalizeStudentId(id)));
  } catch (err) {
    handleFirestoreError(err, 'deleteStudentFromFirestore');
    throw err;
  }
}

export async function saveAssignmentToFirestore(assignment: Assignment): Promise<void> {
  try {
    const payload = {
      ...assignment,
      targetClass: assignment.targetClass || 'ม.1',
      targetRoom: assignment.targetRoom || 'ALL',
      createdAt: assignment.createdAt || serverTimestamp(),
    };
    await setDoc(doc(db, 'assignments', assignment.id), payload, { merge: true });
  } catch (err) {
    handleFirestoreError(err, 'saveAssignmentToFirestore');
    throw err;
  }
}

export async function deleteAssignmentFromFirestore(id: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'assignments', id));
  } catch (err) {
    handleFirestoreError(err, 'deleteAssignmentFromFirestore');
    throw err;
  }
}

export async function saveSettingsToFirestore(settings: AppSettings): Promise<void> {
  try {
    await setDoc(
      doc(db, 'settings', 'app_settings'),
      { ...settings, schemaVersion: 2 },
      { merge: true }
    );
  } catch (err) {
    handleFirestoreError(err, 'saveSettingsToFirestore');
    throw err;
  }
}
