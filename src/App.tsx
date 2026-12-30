import React, { useCallback, useEffect, useRef, useState } from 'react';
import { QueryDocumentSnapshot, DocumentData } from 'firebase/firestore';
import { Header } from './components/Header';
import { StudentView } from './components/StudentView/StudentView';
import { TeacherView } from './components/TeacherView/TeacherView';
import { PasswordModal } from './components/Modals/PasswordModal';
import { LightboxModal } from './components/Modals/LightboxModal';
import { CameraModal } from './components/Modals/CameraModal';
import {
  AppSettings,
  Assignment,
  AttachmentItem,
  Role,
  Student,
  Subject,
  Submission,
} from './types';
import { DEFAULT_SETTINGS, isAssignmentLate } from './utils/assignmentLogic';
import { sendToGoogleSheet } from './utils/storage';
import {
  submitWork,
  gradeAndDelete,
  normalizeStudentId,
  fetchSettingsOnce,
  fetchDashboardCountsServer,
  fetchRecentAssignmentsLimit5,
  fetchStudentById,
  fetchSubjectsOnce,
  fetchAssignmentsByTargetClass,
  fetchStudentSubmissionsOnce,
  fetchAllStudentsOnce,
  fetchAllAssignmentsOnce,
  fetchPendingSubmissionsLimit20,
  fetchReportSubmissionsOnce,
  saveSubjectToFirestore,
  deleteSubjectFromFirestore,
  saveStudentToFirestore,
  deleteStudentFromFirestore,
  saveAssignmentToFirestore,
  deleteAssignmentFromFirestore,
  saveSettingsToFirestore,
  saveSubmissionRecordToFirestore,
} from './firebase';

export default function App() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);

  // Student-scoped state (never polluted with other students' data)
  const [activeStudent, setActiveStudent] = useState<Student | null>(null);
  const [studentAssignments, setStudentAssignments] = useState<Assignment[]>([]);
  const [studentSubmissions, setStudentSubmissions] = useState<Submission[]>([]);
  const [studentLoginError, setStudentLoginError] = useState<string | null>(null);
  const [isLoadingStudent, setIsLoadingStudent] = useState<boolean>(false);
  const [isLoadingHistory, setIsLoadingHistory] = useState<boolean>(false);
  const [hasLoadedHistory, setHasLoadedHistory] = useState<boolean>(false);

  // Teacher-scoped state (lazy loaded once per tab/view)
  const [pendingSubmissions, setPendingSubmissions] = useState<Submission[]>([]);
  const [lastPendingDoc, setLastPendingDoc] =
    useState<QueryDocumentSnapshot<DocumentData> | null>(null);
  const [hasMorePending, setHasMorePending] = useState<boolean>(false);
  const [isLoadingPending, setIsLoadingPending] = useState<boolean>(false);

  // Teacher Dashboard cached state (strictly loaded ONCE per session)
  const [dashboardCounts, setDashboardCounts] = useState({
    totalStudents: 0,
    totalAssignments: 0,
    totalSubmitted: 0,
    totalPending: 0,
  });
  const [recentAssignments, setRecentAssignments] = useState<Assignment[]>([]);
  const [isLoadingDashboard, setIsLoadingDashboard] = useState<boolean>(false);

  const [reportSubmissions, setReportSubmissions] = useState<Submission[]>([]);
  const [isLoadingReports, setIsLoadingReports] = useState<boolean>(false);

  const hasLoadedTeacherBaseRef = useRef<boolean>(false);
  const hasLoadedDashboardRef = useRef<boolean>(false);
  const hasLoadedPendingRef = useRef<boolean>(false);
  const hasLoadedReportsRef = useRef<boolean>(false);
  const inFlightWritesRef = useRef<Set<string>>(new Set());

  // App Role
  const [currentRole, setCurrentRole] = useState<Role>('student');
  const [isTeacherAuthenticated, setIsTeacherAuthenticated] = useState<boolean>(false);
  const [isPasswordModalOpen, setIsPasswordModalOpen] = useState<boolean>(false);

  // Global Modals
  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  const [isCameraModalOpen, setIsCameraModalOpen] = useState<boolean>(false);
  const [cameraCapturedPhoto, setCameraCapturedPhoto] = useState<string | null>(null);

  // Toast banner state
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = setTimeout(() => {
      setToastMessage((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const handleClearCapturedPhoto = useCallback(() => {
    setCameraCapturedPhoto(null);
  }, []);

  const handleOpenCamera = useCallback(() => {
    setIsCameraModalOpen(true);
  }, []);

  const handlePreviewImage = useCallback((url: string) => {
    setLightboxImage(url);
  }, []);

  // Student search / login by exact trimmed String ID (getDoc 1 read + targetClass assignments)
  const handleSearchStudentById = useCallback(
    async (rawId: string) => {
      const cleanId = normalizeStudentId(rawId);
      if (!cleanId) {
        setActiveStudent(null);
        setStudentAssignments([]);
        setStudentSubmissions([]);
        setHasLoadedHistory(false);
        setStudentLoginError('กรุณากรอกรหัสนักเรียน');
        return;
      }

      setIsLoadingStudent(true);
      setStudentLoginError(null);

      try {
        const foundStudent = await fetchStudentById(cleanId);
        if (!foundStudent) {
          // Explicit error and ZERO data shown
          setActiveStudent(null);
          setStudentAssignments([]);
          setStudentSubmissions([]);
          setHasLoadedHistory(false);
          const errMsg = `ไม่พบข้อมูลรหัสนักเรียน "${cleanId}" ในระบบ กรุณาตรวจสอบรหัสอีกครั้ง`;
          setStudentLoginError(errMsg);
          showToast(errMsg);
          return;
        }

        // Fetch only assignments matching student's targetClass (e.g. "ม.1")
        const [classAssignments, loadedSubjects] = await Promise.all([
          fetchAssignmentsByTargetClass(foundStudent.grade),
          subjects.length > 0 ? Promise.resolve(subjects) : fetchSubjectsOnce(),
        ]);

        if (subjects.length === 0 && loadedSubjects.length > 0) {
          setSubjects(loadedSubjects);
        }

        setActiveStudent(foundStudent);
        setStudentAssignments(classAssignments);
        setStudentSubmissions([]);
        setHasLoadedHistory(false);
        setStudentLoginError(null);
        setCurrentRole('student');
        showToast(
          `เข้าสู่ระบบสำเร็จ: ${foundStudent.name} (${foundStudent.grade}/${foundStudent.room})`
        );
      } catch (err: any) {
        setActiveStudent(null);
        setStudentAssignments([]);
        setStudentSubmissions([]);
        setHasLoadedHistory(false);
        setStudentLoginError('เกิดข้อผิดพลาดในการค้นหาข้อมูล: ' + (err?.message || ''));
      } finally {
        setIsLoadingStudent(false);
      }
    },
    [subjects, showToast]
  );

  // Initial ONE-TIME mount effect (NO onSnapshot anywhere)
  useEffect(() => {
    let mounted = true;

    if (typeof window !== 'undefined') {
      (window as any).submitWork = submitWork;
      (window as any).gradeAndDelete = gradeAndDelete;
    }

    const bootstrap = async () => {
      const [loadedSettings, loadedSubjects] = await Promise.all([
        fetchSettingsOnce(),
        fetchSubjectsOnce(),
      ]);

      if (!mounted) return;
      setSettings(loadedSettings);
      setSubjects(loadedSubjects);

      if (typeof window !== 'undefined') {
        const params = new URLSearchParams(window.location.search);
        const rawUrlStdId = params.get('student_id') || params.get('stdId');
        if (rawUrlStdId !== null) {
          const cleanUrlId = normalizeStudentId(rawUrlStdId);
          if (cleanUrlId) {
            // Execute single getDoc lookup for URL student_id
            setIsLoadingStudent(true);
            try {
              const found = await fetchStudentById(cleanUrlId);
              if (!mounted) return;
              if (!found) {
                setActiveStudent(null);
                setStudentAssignments([]);
                setStudentSubmissions([]);
                setHasLoadedHistory(false);
                setStudentLoginError(
                  `ไม่พบข้อมูลรหัสนักเรียน "${cleanUrlId}" จากลิงก์ QR Code ในระบบ`
                );
              } else {
                const classAssignments = await fetchAssignmentsByTargetClass(found.grade);
                if (!mounted) return;
                setActiveStudent(found);
                setStudentAssignments(classAssignments);
                setStudentSubmissions([]);
                setHasLoadedHistory(false);
                setStudentLoginError(null);
                setCurrentRole('student');
                showToast(
                  `สแกนสำเร็จ: เข้าสู่ระบบในชื่อ ${found.name} (${found.grade}/${found.room})`
                );
              }
            } catch (err: any) {
              if (!mounted) return;
              setActiveStudent(null);
              setStudentAssignments([]);
              setStudentSubmissions([]);
              setStudentLoginError('ไม่สามารถดึงข้อมูลนักเรียนได้: ' + (err?.message || ''));
            } finally {
              if (mounted) setIsLoadingStudent(false);
            }
          }
        }
      }
    };

    bootstrap();

    return () => {
      mounted = false;
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Student History Tab: Fetch ONLY when user clicks "ประวัติการส่งงาน & คะแนน"
  const handleLoadSubmissionHistory = useCallback(
    async (studentId: string, forceRefresh: boolean = false) => {
      const cleanId = normalizeStudentId(studentId);
      if (!cleanId) return;
      if (hasLoadedHistory && !forceRefresh) return;

      setIsLoadingHistory(true);
      try {
        const remoteSubs = await fetchStudentSubmissionsOnce(cleanId);
        setStudentSubmissions((prevLocal) => {
          // Preserve any newly submitted local items from current session if server hasn't returned them yet
          const merged = [...remoteSubs];
          prevLocal.forEach((localItem) => {
            if (
              normalizeStudentId(localItem.studentId) === cleanId &&
              !merged.some(
                (r) =>
                  r.id === localItem.id ||
                  (r.assignmentId && r.assignmentId === localItem.assignmentId)
              )
            ) {
              merged.unshift(localItem);
            }
          });
          return merged;
        });
        setHasLoadedHistory(true);
      } finally {
        setIsLoadingHistory(false);
      }
    },
    [hasLoadedHistory]
  );

  // Teacher Base Data: One-time fetch of students, subjects, assignments
  const handleLoadTeacherBaseData = useCallback(async () => {
    if (hasLoadedTeacherBaseRef.current) return;
    hasLoadedTeacherBaseRef.current = true;
    try {
      const [loadedSubjects, loadedStudents, loadedAssignments] = await Promise.all([
        fetchSubjectsOnce(),
        fetchAllStudentsOnce(),
        fetchAllAssignmentsOnce(),
      ]);
      setSubjects(loadedSubjects);
      setStudents(loadedStudents);
      setAssignments(loadedAssignments);
    } catch (err) {
      hasLoadedTeacherBaseRef.current = false;
      console.error('Failed to load teacher base data:', err);
    }
  }, []);

  // Teacher Dashboard: One-time load of 4 getCountFromServer() + limit(5)
  const handleLoadDashboardData = useCallback(async () => {
    if (hasLoadedDashboardRef.current) return;
    hasLoadedDashboardRef.current = true;
    setIsLoadingDashboard(true);
    try {
      const [serverCounts, latestFive] = await Promise.all([
        fetchDashboardCountsServer(),
        fetchRecentAssignmentsLimit5(),
      ]);
      setDashboardCounts(serverCounts);
      setRecentAssignments(latestFive);
    } catch (err) {
      hasLoadedDashboardRef.current = false;
      console.error('Failed to load dashboard data:', err);
    } finally {
      setIsLoadingDashboard(false);
    }
  }, []);

  // Teacher Grading Tab: Query pending submissions with limit(20) (cached on revisit)
  const handleLoadPendingSubmissions = useCallback(
    async (reset: boolean = true) => {
      if (reset && hasLoadedPendingRef.current) return;
      if (reset) hasLoadedPendingRef.current = true;
      setIsLoadingPending(true);
      try {
        const cursor = reset ? null : lastPendingDoc;
        const result = await fetchPendingSubmissionsLimit20(cursor);
        setPendingSubmissions((prev) => {
          if (reset) return result.items;
          const existingIds = new Set(prev.map((p) => p.id));
          const additions = result.items.filter((i) => !existingIds.has(i.id));
          return [...prev, ...additions];
        });
        setLastPendingDoc(result.lastDoc);
        setHasMorePending(result.hasMore);
      } catch (err) {
        if (reset) hasLoadedPendingRef.current = false;
        console.error('Failed to load pending submissions:', err);
      } finally {
        setIsLoadingPending(false);
      }
    },
    [lastPendingDoc]
  );

  // Teacher Reports Tab: One-time bounded fetch
  const handleLoadReportSubmissions = useCallback(async () => {
    if (hasLoadedReportsRef.current) return;
    hasLoadedReportsRef.current = true;
    setIsLoadingReports(true);
    try {
      const list = await fetchReportSubmissionsOnce(200);
      setReportSubmissions(list);
    } catch (err) {
      hasLoadedReportsRef.current = false;
      console.error('Failed to load report submissions:', err);
    } finally {
      setIsLoadingReports(false);
    }
  }, []);

  // Role Switching Logic
  const handleSwitchRole = (role: Role) => {
    if (role === 'teacher') {
      if (!isTeacherAuthenticated) {
        setIsPasswordModalOpen(true);
        return;
      }
      setCurrentRole('teacher');
    } else {
      setCurrentRole('student');
    }
  };

  const handlePasswordSuccess = () => {
    setIsTeacherAuthenticated(true);
    setIsPasswordModalOpen(false);
    setCurrentRole('teacher');
    showToast('เข้าสู่ระบบมุมมองคุณครูเรียบร้อย');
  };

  const handleLockTeacherView = () => {
    setIsTeacherAuthenticated(false);
    setCurrentRole('student');
    showToast('ออกจากมุมมองคุณครูเรียบร้อยแล้ว');
  };

  // Student Work Submission (<= 300KB compression, single Firestore write, immediate client UI status update)
  const handleSubmitWork = async (newSub: {
    assignmentId: string;
    studentId: string;
    url: string;
    attachments: AttachmentItem[];
    comment: string;
    imageFile?: File | Blob | null;
  }) => {
    const cleanStudentId = normalizeStudentId(newSub.studentId);
    const targetAssign =
      studentAssignments.find((a) => a.id === newSub.assignmentId) ||
      assignments.find((a) => a.id === newSub.assignmentId);
    const targetStudent =
      activeStudent && normalizeStudentId(activeStudent.id) === cleanStudentId
        ? activeStudent
        : students.find((s) => normalizeStudentId(s.id) === cleanStudentId) || null;
    const targetSubject = subjects.find((s) => s.id === targetAssign?.subjectId);

    const isLate = targetAssign ? isAssignmentLate(targetAssign.dueDate) : false;
    const submitDateIso = new Date().toISOString();
    const title = targetAssign?.title || 'ส่งงาน';
    const studentName = targetStudent?.name || '';

    let uploadedFilePath: string | undefined = undefined;
    let uploadedFileUrl: string | undefined = undefined;
    let docId = 'SUBM_' + Date.now();

    if (newSub.imageFile && targetStudent) {
      // Single write via submitWork (compress <= 300KB + upload + addDoc)
      const fbResult = await submitWork(cleanStudentId, studentName, title, newSub.imageFile, {
        assignmentId: newSub.assignmentId,
        submitDate: submitDateIso,
        url: newSub.url,
        comment: newSub.comment,
        isLate,
        attachments: newSub.attachments,
      });
      uploadedFilePath = fbResult.filePath;
      uploadedFileUrl = fbResult.fileUrl;
      docId = fbResult.docId;
    } else {
      const recordForWrite: Submission = {
        id: docId,
        assignmentId: newSub.assignmentId,
        studentId: cleanStudentId,
        submitDate: submitDateIso,
        url: newSub.url,
        attachments: newSub.attachments,
        comment: newSub.comment,
        score: 0,
        graded: false,
        isLate,
      };
      await saveSubmissionRecordToFirestore(recordForWrite, { studentName, title });
    }

    const submissionRecord: Submission = {
      id: docId,
      firebaseDocId: docId,
      assignmentId: newSub.assignmentId,
      studentId: cleanStudentId,
      submitDate: submitDateIso,
      url: newSub.url,
      attachments: newSub.attachments,
      comment: newSub.comment,
      score: 0,
      graded: false,
      isLate,
      filePath: uploadedFilePath,
      fileUrl: uploadedFileUrl,
    };

    // Immediate client state update -> flips UI badge to "ส่งแล้ว" with ZERO Firestore re-fetch
    setStudentSubmissions((prev) => {
      const filtered = prev.filter(
        (s) =>
          !(
            s.assignmentId === newSub.assignmentId &&
            normalizeStudentId(s.studentId) === cleanStudentId
          )
      );
      return [submissionRecord, ...filtered];
    });
    if (hasLoadedPendingRef.current) {
      setPendingSubmissions((prev) => [submissionRecord, ...prev]);
    }
    if (hasLoadedDashboardRef.current) {
      setDashboardCounts((c) => ({
        ...c,
        totalSubmitted: c.totalSubmitted + 1,
        totalPending: c.totalPending + 1,
      }));
    }

    showToast(
      uploadedFileUrl
        ? isLate
          ? 'ย่อภาพ (≤300KB) และส่งงานสำเร็จ (ส่งช้ากว่ากำหนด)'
          : 'ย่อภาพ (≤300KB) และส่งงานขึ้นระบบสำเร็จเรียบร้อย'
        : isLate
        ? 'บันทึกการส่งงานสำเร็จ (ส่งช้ากว่ากำหนด)'
        : 'บันทึกการส่งงานเข้าสู่ระบบเรียบร้อยแล้ว'
    );

    if (settings.googleSheetUrl && targetStudent && targetAssign) {
      sendToGoogleSheet(settings.googleSheetUrl, {
        studentId: targetStudent.id,
        studentName: targetStudent.name,
        subject: targetSubject?.name || '',
        assignmentTitle: targetAssign.title,
        link: newSub.url || uploadedFileUrl || '',
        attachments: newSub.attachments.map((a) => a.name).join(', '),
        maxScore: targetAssign.maxScore,
        status: isLate ? 'ส่งแล้ว (ส่งช้า)' : 'ส่งแล้ว',
      });
    }
  };

  // Teacher Handlers: Assignments (Await write + lock duplicates + update state directly — zero re-fetch)
  const handleSaveAssignment = async (data: {
    id?: string;
    title: string;
    subjectId: string;
    maxScore: number;
    materialUrl?: string;
    dueDate: string;
  }) => {
    const lockKey = data.id ? `save-assignment:${data.id}` : 'save-assignment:new';
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      const subj = subjects.find((s) => s.id === data.subjectId);
      const targetClass = subj?.grade || 'ม.1';
      const targetRoom = subj?.room || 'ALL';

      if (data.id) {
        const existing = assignments.find((a) => a.id === data.id);
        const updated: Assignment = {
          id: data.id,
          title: data.title,
          subjectId: data.subjectId,
          targetClass,
          targetRoom,
          maxScore: data.maxScore,
          materialUrl: data.materialUrl,
          dueDate: data.dueDate,
          createdAt: existing?.createdAt || new Date().toISOString(),
        };
        await saveAssignmentToFirestore(updated);
        setAssignments((prev) => prev.map((a) => (a.id === data.id ? updated : a)));
        setStudentAssignments((prev) => prev.map((a) => (a.id === data.id ? updated : a)));
        if (hasLoadedDashboardRef.current) {
          setRecentAssignments((prev) => prev.map((a) => (a.id === data.id ? updated : a)));
        }
        showToast('อัปเดตงานที่มอบหมายเรียบร้อย');
      } else {
        const newAssign: Assignment = {
          id: 'ASN_' + Date.now(),
          title: data.title,
          subjectId: data.subjectId,
          targetClass,
          targetRoom,
          maxScore: data.maxScore,
          materialUrl: data.materialUrl,
          dueDate: data.dueDate,
          createdAt: new Date().toISOString(),
        };
        await saveAssignmentToFirestore({ ...newAssign, createdAt: undefined });
        setAssignments((prev) => [newAssign, ...prev]);
        if (activeStudent && targetClass === activeStudent.grade) {
          setStudentAssignments((prev) => [newAssign, ...prev]);
        }
        if (hasLoadedDashboardRef.current) {
          setDashboardCounts((c) => ({ ...c, totalAssignments: c.totalAssignments + 1 }));
          setRecentAssignments((prev) => [newAssign, ...prev].slice(0, 5));
        }
        showToast('สร้างงานที่มอบหมายใหม่เรียบร้อย');
      }
    } catch (err: any) {
      console.error('Failed to save assignment:', err);
      showToast('เกิดข้อผิดพลาดในการบันทึกงาน: ' + (err?.message || ''));
      throw err;
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  const handleDeleteAssignment = async (id: string) => {
    const lockKey = `delete-assignment:${id}`;
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      await deleteAssignmentFromFirestore(id);
      setAssignments((prev) => prev.filter((a) => a.id !== id));
      setStudentAssignments((prev) => prev.filter((a) => a.id !== id));
      setPendingSubmissions((prev) => prev.filter((s) => s.assignmentId !== id));
      if (hasLoadedDashboardRef.current) {
        setDashboardCounts((c) => ({
          ...c,
          totalAssignments: Math.max(0, c.totalAssignments - 1),
        }));
        setRecentAssignments((prev) => prev.filter((a) => a.id !== id));
      }
      showToast('ลบรายการงานออกจากระบบเรียบร้อย');
    } catch (err: any) {
      console.error('Failed to delete assignment:', err);
      showToast('เกิดข้อผิดพลาดในการลบงาน: ' + (err?.message || ''));
      throw err;
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  // Teacher Handlers: Subjects (Await write + lock duplicates + update state directly — zero re-fetch)
  const handleSaveSubject = async (data: {
    id?: string;
    code: string;
    name: string;
    grade: string;
    room: string;
  }) => {
    const lockKey = data.id ? `save-subject:${data.id}` : 'save-subject:new';
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      if (data.id) {
        const updated: Subject = {
          id: data.id,
          code: data.code,
          name: data.name,
          grade: data.grade,
          room: data.room,
        };
        await saveSubjectToFirestore(updated);
        setSubjects((prev) => prev.map((s) => (s.id === data.id ? updated : s)));
        showToast('แก้ไขข้อมูลรายวิชาเรียบร้อย');
      } else {
        const newSub: Subject = {
          id: 'SUB_' + Date.now(),
          code: data.code,
          name: data.name,
          grade: data.grade,
          room: data.room,
        };
        await saveSubjectToFirestore(newSub);
        setSubjects((prev) => [...prev, newSub]);
        showToast('เพิ่มรายวิชาใหม่เรียบร้อย');
      }
    } catch (err: any) {
      console.error('Failed to save subject:', err);
      showToast('เกิดข้อผิดพลาดในการบันทึกรายวิชา: ' + (err?.message || ''));
      throw err;
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  const handleDeleteSubject = async (id: string) => {
    const lockKey = `delete-subject:${id}`;
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      await deleteSubjectFromFirestore(id);
      setSubjects((prev) => prev.filter((s) => s.id !== id));
      showToast('ลบรายวิชาออกจากระบบเรียบร้อย');
    } catch (err: any) {
      console.error('Failed to delete subject:', err);
      showToast('เกิดข้อผิดพลาดในการลบรายวิชา: ' + (err?.message || ''));
      throw err;
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  // Teacher Handlers: Students (Await write + lock duplicates + update state directly — zero re-fetch)
  const handleSaveStudent = async (data: {
    id: string;
    originalId?: string;
    name: string;
    grade: string;
    room: string;
    number: number;
  }) => {
    const cleanId = normalizeStudentId(data.id);
    const lockKey = data.originalId
      ? `save-student:${normalizeStudentId(data.originalId)}`
      : `save-student:${cleanId}`;
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      if (data.originalId) {
        const cleanOrigId = normalizeStudentId(data.originalId);
        const updated: Student = {
          id: cleanId,
          name: data.name,
          grade: data.grade,
          room: data.room,
          number: data.number,
        };
        await saveStudentToFirestore(updated);
        if (cleanOrigId !== cleanId) {
          await deleteStudentFromFirestore(cleanOrigId);
        }
        setStudents((prev) => prev.map((s) => (s.id === cleanOrigId ? updated : s)));
        if (activeStudent?.id === cleanOrigId) {
          setActiveStudent(updated);
        }
        showToast('แก้ไขข้อมูลนักเรียนเรียบร้อย');
      } else {
        const newStd: Student = {
          id: cleanId,
          name: data.name,
          grade: data.grade,
          room: data.room,
          number: data.number,
        };
        await saveStudentToFirestore(newStd);
        setStudents((prev) => {
          const exists = prev.some((s) => s.id === cleanId);
          return exists ? prev.map((s) => (s.id === cleanId ? newStd : s)) : [...prev, newStd];
        });
        if (hasLoadedDashboardRef.current && !students.some((s) => s.id === cleanId)) {
          setDashboardCounts((c) => ({ ...c, totalStudents: c.totalStudents + 1 }));
        }
        showToast('เพิ่มนักเรียนใหม่เรียบร้อย');
      }
    } catch (err: any) {
      console.error('Failed to save student:', err);
      showToast('เกิดข้อผิดพลาดในการบันทึกข้อมูลนักเรียน: ' + (err?.message || ''));
      throw err;
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  const handleDeleteStudent = async (id: string) => {
    const cleanId = normalizeStudentId(id);
    const lockKey = `delete-student:${cleanId}`;
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      await deleteStudentFromFirestore(cleanId);
      setStudents((prev) => prev.filter((s) => s.id !== cleanId));
      setPendingSubmissions((prev) => prev.filter((s) => s.studentId !== cleanId));
      if (hasLoadedDashboardRef.current) {
        setDashboardCounts((c) => ({
          ...c,
          totalStudents: Math.max(0, c.totalStudents - 1),
        }));
      }
      if (activeStudent?.id === cleanId) {
        setActiveStudent(null);
        setStudentAssignments([]);
        setStudentSubmissions([]);
      }
      showToast('ลบข้อมูลนักเรียนออกจากระบบเรียบร้อย');
    } catch (err: any) {
      console.error('Failed to delete student:', err);
      showToast('เกิดข้อผิดพลาดในการลบข้อมูลนักเรียน: ' + (err?.message || ''));
      throw err;
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  // Teacher Handlers: Single submission gradeAndDelete -> remove from pending state immediately
  const handleGradeAndDelete = async (
    docId: string,
    filePath: string,
    score: number,
    submissionId: string
  ) => {
    const lockKey = `grade:${docId}`;
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      await gradeAndDelete(docId, filePath, score);
      setPendingSubmissions((prev) =>
        prev.filter((sub) => sub.id !== submissionId && sub.firebaseDocId !== docId)
      );
      setReportSubmissions((prev) =>
        prev.map((sub) =>
          sub.id === submissionId || sub.firebaseDocId === docId
            ? { ...sub, score, graded: true, storageDeleted: true, fileUrl: undefined }
            : sub
        )
      );
      if (hasLoadedDashboardRef.current) {
        setDashboardCounts((c) => ({
          ...c,
          totalPending: Math.max(0, c.totalPending - 1),
        }));
      }
      showToast(
        `ตรวจงาน & ลบไฟล์ใน Storage คืนโควต้าสำเร็จ (ให้ ${score} คะแนน)`
      );
    } catch (err: any) {
      console.error('Error during gradeAndDelete:', err);
      showToast('เกิดข้อผิดพลาดใน gradeAndDelete: ' + (err?.message || ''));
      throw err;
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  // Teacher Handlers: Batch Grading -> remove all graded items from pending state immediately
  const handleSaveGrades = async (updates: Array<{ submissionId: string; score: number }>) => {
    const lockKey = 'grade:batch';
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      const gradedIds = new Set(updates.map((u) => u.submissionId));

      await Promise.all(
        updates.map(async (u) => {
          const sub = pendingSubmissions.find((s) => s.id === u.submissionId);
          if (sub) {
            await gradeAndDelete(sub.firebaseDocId || sub.id, sub.filePath || '', u.score).catch(
              (err) => console.warn('Batch gradeAndDelete notice:', err)
            );
          }
        })
      );

      // Immediately remove graded items from pending submissions state
      setPendingSubmissions((prev) => prev.filter((sub) => !gradedIds.has(sub.id)));
      setReportSubmissions((prev) =>
        prev.map((sub) => {
          const match = updates.find((u) => u.submissionId === sub.id);
          return match
            ? {
                ...sub,
                score: match.score,
                graded: true,
                storageDeleted: sub.filePath ? true : sub.storageDeleted,
                fileUrl: sub.filePath ? undefined : sub.fileUrl,
              }
            : sub;
        })
      );
      if (hasLoadedDashboardRef.current) {
        setDashboardCounts((c) => ({
          ...c,
          totalPending: Math.max(0, c.totalPending - updates.length),
        }));
      }
      showToast('บันทึกคะแนนและนำรายการที่ตรวจแล้วออกจากรายการรอตรวจเรียบร้อย');
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  // Teacher Handlers: Settings (Await write + lock duplicates)
  const handleSaveSettings = async (newSettings: AppSettings) => {
    const lockKey = 'save-settings';
    if (inFlightWritesRef.current.has(lockKey)) return;
    inFlightWritesRef.current.add(lockKey);

    try {
      await saveSettingsToFirestore(newSettings);
      setSettings(newSettings);
      showToast('บันทึกการตั้งค่าระบบเรียบร้อย');
    } catch (err: any) {
      console.error('Failed to save settings:', err);
      showToast('เกิดข้อผิดพลาดในการบันทึกการตั้งค่า: ' + (err?.message || ''));
      throw err;
    } finally {
      inFlightWritesRef.current.delete(lockKey);
    }
  };

  return (
    <div className="min-h-screen flex flex-col font-sans text-slate-800 antialiased selection:bg-sky-500 selection:text-white pb-12">
      {/* Top Fixed Navigation Bar */}
      <Header
        schoolName={settings.schoolName}
        schoolLogo={settings.schoolLogo}
        currentRole={currentRole}
        onSwitchRole={handleSwitchRole}
      />

      {/* Toast Alert Banner */}
      {toastMessage && (
        <div className="fixed top-20 right-4 z-50 bg-slate-900/90 text-white px-4 py-2.5 rounded-xl shadow-2xl backdrop-blur border border-white/20 text-xs sm:text-sm font-semibold flex items-center gap-2 animate-in slide-in-from-top-4 duration-200">
          <span className="w-2 h-2 rounded-full bg-emerald-400"></span>
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Main Container */}
      <main className="flex-grow max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {currentRole === 'student' ? (
          <StudentView
            subjects={subjects}
            assignments={studentAssignments}
            submissions={studentSubmissions}
            activeStudent={activeStudent}
            studentLoginError={studentLoginError}
            isLoadingStudent={isLoadingStudent}
            isLoadingHistory={isLoadingHistory}
            hasLoadedHistory={hasLoadedHistory}
            onSearchStudentById={handleSearchStudentById}
            onLoadSubmissionHistory={handleLoadSubmissionHistory}
            onSubmitWork={handleSubmitWork}
            onOpenCamera={handleOpenCamera}
            cameraCapturedPhoto={cameraCapturedPhoto}
            onClearCapturedPhoto={handleClearCapturedPhoto}
            onPreviewImage={handlePreviewImage}
          />
        ) : (
          <TeacherView
            settings={settings}
            subjects={subjects}
            students={students}
            assignments={assignments}
            pendingSubmissions={pendingSubmissions}
            reportSubmissions={reportSubmissions}
            dashboardCounts={dashboardCounts}
            recentAssignments={recentAssignments}
            isLoadingDashboard={isLoadingDashboard}
            isLoadingPending={isLoadingPending}
            hasMorePending={hasMorePending}
            isLoadingReports={isLoadingReports}
            onLoadDashboardData={handleLoadDashboardData}
            onLoadTeacherBaseData={handleLoadTeacherBaseData}
            onLoadPendingSubmissions={handleLoadPendingSubmissions}
            onLoadReportSubmissions={handleLoadReportSubmissions}
            onLockTeacherView={handleLockTeacherView}
            onSaveAssignment={handleSaveAssignment}
            onDeleteAssignment={handleDeleteAssignment}
            onSaveSubject={handleSaveSubject}
            onDeleteSubject={handleDeleteSubject}
            onSaveStudent={handleSaveStudent}
            onDeleteStudent={handleDeleteStudent}
            onSaveGrades={handleSaveGrades}
            onGradeAndDelete={handleGradeAndDelete}
            onSaveSettings={handleSaveSettings}
            onPreviewImage={handlePreviewImage}
          />
        )}
      </main>

      {/* Global Modals */}
      <PasswordModal
        isOpen={isPasswordModalOpen}
        onClose={() => setIsPasswordModalOpen(false)}
        onSuccess={handlePasswordSuccess}
        expectedPassword={settings.adminPassword || 'admin1234'}
      />

      <LightboxModal
        imageUrl={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />

      <CameraModal
        isOpen={isCameraModalOpen}
        onClose={() => setIsCameraModalOpen(false)}
        onCapture={(dataUrl) => {
          setCameraCapturedPhoto(dataUrl);
        }}
      />
    </div>
  );
}
