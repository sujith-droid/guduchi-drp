import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';
import { validateAdminToken, validatePatientToken } from '../../shared/admin-session.ts';

// Chat attachments (photos, documents, voice notes) are uploaded here because
// mobile-OTP users hold an opaque AdminSession token that the platform does not
// accept for direct SDK uploads from the browser. We validate that session
// (patient, doctor or admin), then store the file in the app's own Base44
// storage. While the app's monthly integration limit is reached, Base44 storage
// rejects uploads (402), so the file is kept in Cloudinary instead so chat keeps
// working; it returns to in-app storage automatically once the limit resets.

const MAX_BYTES = 15 * 1024 * 1024;
const CLOUDINARY_TIMEOUT_MS = 60000;

// Unsigned upload to our own Cloudinary account, used only as a fallback when
// in-app storage is unavailable.
async function uploadToCloudinary(file: File): Promise<string> {
  const cloudName = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const preset = (process.env.CLOUDINARY_UPLOAD_PRESET || '').trim();
  if (!cloudName || !preset) {
    throw Object.assign(new Error('File storage is not configured'), { status: 500 });
  }

  const body = new FormData();
  body.append('file', file);
  body.append('upload_preset', preset);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/auto/upload`, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(CLOUDINARY_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.secure_url) {
    const detail = data?.error?.message || 'Upload failed';
    throw Object.assign(new Error(detail), { status: 502 });
  }
  return data.secure_url;
}

async function uploadToAppStorage(base44: any, file: File): Promise<string | null> {
  try {
    const { file_url } = await base44.asServiceRole.integrations.Core.UploadPublicFile({ file });
    return file_url || null;
  } catch (_e) {
    // Quota / integration-limit errors: caller falls back to Cloudinary.
    return null;
  }
}

export default async function(req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const form = await req.formData().catch(() => null);
    if (!form) {
      return Response.json({ error: 'file is required' }, { status: 400 });
    }

    const adminToken = form.get('adminToken');
    const file = form.get('file');

    if (!file || typeof file === 'string') {
      return Response.json({ error: 'file is required' }, { status: 400 });
    }
    if (file.size > MAX_BYTES) {
      return Response.json({ error: 'File is too large (max 15 MB)' }, { status: 413 });
    }

    const token = typeof adminToken === 'string' ? adminToken : undefined;
    try {
      await validatePatientToken(base44, token);
    } catch (_e) {
      await validateAdminToken(base44, token);
    }

    const stored = await uploadToAppStorage(base44, file as File);
    if (stored) {
      return Response.json({ file_url: stored, storage: 'base44' });
    }

    const file_url = await uploadToCloudinary(file as File);
    return Response.json({ file_url, storage: 'cloudinary' });
  } catch (error) {
    return Response.json({ error: error.message || 'Upload failed' }, { status: error.status || 500 });
  }
}