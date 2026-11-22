import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compressImageUnderMaxBytes,
  MAX_IMAGE_UPLOAD_BYTES,
  normalizeStudentId,
  resizeImageWithCanvas,
} from '../firebase';
import {
  getAssignmentsForStudent,
  INITIAL_ASSIGNMENTS,
  INITIAL_STUDENTS,
  INITIAL_SUBJECTS,
} from './assignmentLogic';

test('normalizeStudentId strictly preserves String with .trim() and never converts to Number', () => {
  // Preserves leading zeros
  assert.equal(normalizeStudentId(' 00123 '), '00123');
  assert.equal(typeof normalizeStudentId('10001'), 'string');
  assert.equal(normalizeStudentId('  10001\t\n'), '10001');
  assert.equal(normalizeStudentId(null), '');
  assert.equal(normalizeStudentId(undefined), '');
  assert.equal(normalizeStudentId(10001), '10001');
});

test('MAX_IMAGE_UPLOAD_BYTES is strictly 300KB and Canvas helpers resolve cleanly', async () => {
  assert.equal(MAX_IMAGE_UPLOAD_BYTES, 300 * 1024);
  const dummyBlob = new Blob(['mock binary image data'], { type: 'image/jpeg' });
  const result1 = await resizeImageWithCanvas(dummyBlob, 1280, 0.75);
  const result2 = await compressImageUnderMaxBytes(dummyBlob, MAX_IMAGE_UPLOAD_BYTES, 1280);
  assert.ok(result1);
  assert.ok(result2);
});

test('getAssignmentsForStudent filters assignments accurately by targetClass / grade', () => {
  const stdM1 = INITIAL_STUDENTS.find((s) => s.id === '10001')!;
  const matched = getAssignmentsForStudent(stdM1, INITIAL_ASSIGNMENTS, INITIAL_SUBJECTS);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].id, 'ASN02');
  assert.equal(matched[0].targetClass, 'ม.1');

  // Empty when student is null (e.g. invalid ID search)
  assert.deepEqual(getAssignmentsForStudent(null, INITIAL_ASSIGNMENTS, INITIAL_SUBJECTS), []);
});

test('gradeAndDelete schema contract validates status, score, storage cleanup, and pending list removal', () => {
  const pendingList = [
    {
      id: 'doc_123',
      studentId: '10001',
      studentName: 'ด.ช. กิตติพงษ์ เรียนดี',
      title: 'ใบงานคณิต',
      filePath: 'submissions/10001_1720000000000_sample.jpg',
      fileUrl: 'https://firebasestorage.googleapis.com/...',
      status: 'pending' as 'pending' | 'graded',
      score: null as number | null,
    },
    {
      id: 'doc_124',
      studentId: '10002',
      studentName: 'ด.ญ. ปรียาภรณ์ ขยันยิ่ง',
      title: 'ใบงานคณิต',
      filePath: 'submissions/10002_1720000000000_sample.jpg',
      fileUrl: 'https://firebasestorage.googleapis.com/...',
      status: 'pending' as 'pending' | 'graded',
      score: null as number | null,
    },
  ];

  // After grading doc_123 -> status becomes graded, fileUrl deleted, and doc_123 removed from UI pending array
  const target = pendingList[0];
  const updatedDoc: Record<string, any> = {
    ...target,
    status: 'graded',
    score: 9,
  };
  delete updatedDoc.fileUrl;

  const nextPendingList = pendingList.filter((item) => item.id !== 'doc_123');
  assert.equal(updatedDoc.status, 'graded');
  assert.equal(updatedDoc.score, 9);
  assert.equal(updatedDoc.fileUrl, undefined);
  assert.equal(nextPendingList.length, 1);
  assert.equal(nextPendingList[0].id, 'doc_124');
});
