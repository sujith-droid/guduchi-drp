import { createClientFromRequest } from 'npm:@base44/sdk@0.8.51';
import { validateAdminToken } from '../../shared/admin-session.ts';
import { sendPushToUser } from '../../shared/firebase-push.ts';
import { filterAll, listAll, normalizeFilterResult } from '../../shared/pagination.ts';
import { assignPatientToCoach } from '../../shared/assign-patient.ts';

export default async function(req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json();
    const { adminToken, action, ...payload } = body;
    const session = await validateAdminToken(base44, adminToken);

    const doctorEmail = session.user_email;
    const isAdmin = session.role === "admin" || doctorEmail?.includes("sujith@guduchiayurveda");
    // Health Coaches ("doctor") and admins may assign patients; viewers are read-only.
    const canAssignPatients = session.role === "doctor" || session.role === "admin";

    switch (action) {
      // ── DoctorDashboard ──────────────────────────────────────────
      case 'getData': {
        const query = isAdmin ? { status: "active" } : { doctor_email: doctorEmail, status: "active" };
        // Only fetch logs from the last 7 days — the dashboard filters to this
        // window anyway, and fetching ALL historical logs produced a 1.3 MB
        // response that froze the app on load.
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const assignments = await filterAll(base44.asServiceRole.entities.PatientDoctorAssignment, query);
        // Only fetch logs for the assigned patients (last 7 days) — avoids
        // pulling logs for patients this doctor doesn't manage.
        const patientEmailsForLogs = [...new Set(assignments.map((a) => a.patient_email))];
        const recentLogs = patientEmailsForLogs.length > 0
          ? normalizeFilterResult(await base44.asServiceRole.entities.DailyLog.filter(
              { patient_email: { $in: patientEmailsForLogs }, date: { $gte: sevenDaysAgo } },
              "-date", 500
            ))
          : [];
        // Strip metadata fields the dashboard doesn't need — keeps the response
        // small so it loads fast on mobile and doesn't trigger 429 rate limits.
        const slimAssignments = assignments.map(a => ({
          id: a.id,
          patient_email: a.patient_email,
          doctor_email: a.doctor_email,
          patient_name: a.patient_name,
          doctor_name: a.doctor_name,
          patient_id: a.patient_id,
          status: a.status,
          program_duration: a.program_duration,
        }));
        const slimLogs = recentLogs.map(l => ({
          id: l.id,
          patient_email: l.patient_email,
          date: l.date,
          before_food_morning: l.before_food_morning,
          before_food_afternoon: l.before_food_afternoon,
          before_food_night: l.before_food_night,
          after_food_morning: l.after_food_morning,
          after_food_afternoon: l.after_food_afternoon,
          after_food_night: l.after_food_night,
          random_sugar: l.random_sugar,
          weight: l.weight,
          step_count: l.step_count,
          notes: l.notes,
        }));
        // Latest log date per patient, whatever its age, so a patient who has
        // older readings shows as "Inactive" instead of "No Data".
        const lastLogDates = {};
        if (patientEmailsForLogs.length > 0) {
          try {
            const agg = await base44.asServiceRole.entities.DailyLog.aggregate({
              query: { patient_email: { $in: patientEmailsForLogs } },
              groupBy: 'patient_email',
              max: ['date'],
            });
            for (const row of (agg?.rows || [])) {
              if (row.patient_email && row.max_date) lastLogDates[row.patient_email] = row.max_date;
            }
          } catch (e) {}
        }
        // Fetch phone numbers and names for all assigned patients in a single query.
        const patientEmails = [...new Set(slimAssignments.map((a) => a.patient_email))];
        const patientPhones = {};
        const patientNames = {};
        const staffEmails = new Set();
        if (patientEmails.length > 0) {
          try {
            const users = normalizeFilterResult(await base44.asServiceRole.entities.User.filter({ email: { $in: patientEmails } }));
            for (const u of users) {
              if (u.phone) patientPhones[u.email] = u.phone;
              if (u.full_name) patientNames[u.email] = u.full_name;
              if (['doctor', 'viewer', 'admin', 'subadmin'].includes(u.role)) staffEmails.add(u.email);
            }
          } catch (e) {}
        }
        // Doctors, Health Coaches and admins are staff — they are never shown
        // as patients, even if an old assignment row still exists for them.
        const visibleAssignments = slimAssignments.filter((a) => !staffEmails.has(a.patient_email));
        // `canAssign` is resolved from the validated server session, so the
        // Assign Patient option shows for Health Coaches even when the role
        // cached in the browser session is out of date.
        return Response.json({ assignments: visibleAssignments, recentLogs: slimLogs, lastLogDates, patientPhones, patientNames, canAssign: canAssignPatients });
      }

      // ── PatientDetail ─────────────────────────────────────────────
      case 'getPatientData': {
        const { patientEmail, period } = payload;
        if (!patientEmail) return Response.json({ error: 'patientEmail is required' }, { status: 400 });
        const assignQuery = isAdmin
          ? { patient_email: patientEmail, status: "active" }
          : { patient_email: patientEmail, doctor_email: doctorEmail, status: "active" };
        const [assignmentResult, logResult] = await Promise.all([
          base44.asServiceRole.entities.PatientDoctorAssignment.filter(assignQuery),
          base44.asServiceRole.entities.DailyLog.filter({ patient_email: patientEmail }, "-date", Number(period) || 30),
        ]);
        const assignments = normalizeFilterResult(assignmentResult);
        const logs = normalizeFilterResult(logResult);
        let patientPhone = null;
        try {
          const phoneUsers = normalizeFilterResult(await base44.asServiceRole.entities.User.filter({ email: patientEmail }));
          if (phoneUsers[0]?.phone) patientPhone = phoneUsers[0].phone;
        } catch (e) {}
        return Response.json({ assignment: assignments[0] || null, logs, patientPhone });
      }

      case 'savePatientId': {
        if (session.role === "viewer") {
          return Response.json({ error: 'Doctors have read-only access.' }, { status: 403 });
        }
        const { assignmentId, patientId } = payload;
        if (!assignmentId) return Response.json({ error: 'assignmentId is required' }, { status: 400 });
        await base44.asServiceRole.entities.PatientDoctorAssignment.update(assignmentId, { patient_id: (patientId || "").trim() });
        if ((patientId || "").trim()) {
          // Find the patient email to notify
          const assignments = normalizeFilterResult(await base44.asServiceRole.entities.PatientDoctorAssignment.filter({ id: assignmentId }));
          const patientEmail = assignments[0]?.patient_email;
          if (patientEmail) {
            await base44.asServiceRole.entities.Notification.create({
              user_email: patientEmail,
              title: "Patient ID Assigned",
              message: `Your Health Coach has assigned you the Patient ID: ${(patientId || "").trim()}. You can view it on your profile.`,
              type: "info",
            });
          }
        }
        return Response.json({ success: true });
      }

      // ── Chat ──────────────────────────────────────────────────────
      case 'getConversations': {
        const query = isAdmin
          ? { status: "active" }
          : { doctor_email: doctorEmail, status: "active" };
        const assignmentResult = await base44.asServiceRole.entities.PatientDoctorAssignment.filter(query);
        const assignments = normalizeFilterResult(assignmentResult);

        // Read-only Doctors ("viewer") never chat themselves: patients only chat
        // with their Health Coach. So a Doctor sees the patient ↔ Health Coach
        // conversation of every patient assigned to them.
        if (session.role === "viewer") {
          const patientEmails = [...new Set(assignments.map((a) => a.patient_email))].filter(Boolean);
          let relevant = [];
          if (patientEmails.length > 0) {
            const [fromPatients, toPatients] = await Promise.all([
              base44.asServiceRole.entities.ChatMessage.filter({ sender_email: { $in: patientEmails } }, "-created_date", 500),
              base44.asServiceRole.entities.ChatMessage.filter({ receiver_email: { $in: patientEmails } }, "-created_date", 500),
            ]);
            relevant = [...normalizeFilterResult(fromPatients), ...normalizeFilterResult(toPatients)];
          }

          // Latest message per conversation, plus which conversation belongs to
          // each patient (the patient's Health Coach is the other party).
          const convLatest = {};
          const patientConv = {};
          for (const m of relevant) {
            const cid = m.conversation_id;
            if (!cid) continue;
            if (!convLatest[cid] || new Date(m.created_date) > new Date(convLatest[cid].created_date)) {
              convLatest[cid] = m;
            }
            const patientEmail = patientEmails.find((e) => e === m.sender_email || e === m.receiver_email);
            if (!patientEmail) continue;
            const coachEmail = m.sender_email === patientEmail ? m.receiver_email : m.sender_email;
            const prev = patientConv[patientEmail];
            if (!prev || new Date(m.created_date) > new Date(prev.date)) {
              patientConv[patientEmail] = { cid, coachEmail, date: m.created_date };
            }
          }

          const coachEmails = [...new Set(Object.values(patientConv).map((p) => p.coachEmail))].filter(Boolean);
          const coachUsers = coachEmails.length > 0
            ? normalizeFilterResult(await base44.asServiceRole.entities.User.filter({ email: { $in: coachEmails } }))
            : [];
          const coachNames = {};
          for (const u of coachUsers) coachNames[u.email] = u.display_name || u.full_name || u.email;

          const viewerConversations = assignments.map((a) => {
            const conv = patientConv[a.patient_email];
            const coachEmail = conv?.coachEmail || a.doctor_email;
            const lastMsg = conv ? convLatest[conv.cid] : null;
            return {
              ...a,
              doctor_email: coachEmail,
              doctor_name: coachNames[coachEmail] || a.doctor_name || coachEmail,
              last_message: lastMsg?.message || (lastMsg?.image_url ? "📷 Photo" : (lastMsg?.audio_url ? "🎤 Voice message" : "")),
              last_message_date: lastMsg?.created_date,
              last_message_sender: lastMsg?.sender_email,
            };
          }).sort((a, b) => new Date(b.last_message_date || 0) - new Date(a.last_message_date || 0));

          return Response.json({ assignments: viewerConversations, unreadMap: {} });
        }

        // Get all messages involving this doctor (500 per direction is ample
        // for any single doctor's history).
        const [sentResult, receivedResult] = await Promise.all([
          base44.asServiceRole.entities.ChatMessage.filter({ sender_email: doctorEmail }, "-created_date", 500),
          base44.asServiceRole.entities.ChatMessage.filter({ receiver_email: doctorEmail }, "-created_date", 500),
        ]);
        const sentMsgs = normalizeFilterResult(sentResult);
        const receivedMsgs = normalizeFilterResult(receivedResult);
        const allMsgs = [...sentMsgs, ...receivedMsgs];

        // Build conversation -> latest message map
        const convLatest = {};
        const convUnread = {};
        for (const m of allMsgs) {
          const cid = m.conversation_id;
          if (!convLatest[cid] || new Date(m.created_date) > new Date(convLatest[cid].created_date)) {
            convLatest[cid] = m;
          }
          if (m.receiver_email === doctorEmail && !m.is_read) {
            convUnread[cid] = (convUnread[cid] || 0) + 1;
          }
        }

        // Return ALL assignments (so doctors can initiate chats with newly
        // assigned patients), sorted by latest message — those with no
        // messages sort to the end.
        const conversationsWithMsgs = assignments
          .slice()
          .sort((a, b) => {
            const cidA = [a.patient_email, a.doctor_email].sort().join("_");
            const cidB = [b.patient_email, b.doctor_email].sort().join("_");
            return new Date(convLatest[cidB]?.created_date || 0) - new Date(convLatest[cidA]?.created_date || 0);
          });

        // Attach latest message preview
        const conversations = conversationsWithMsgs.map((a) => {
          const cid = [a.patient_email, a.doctor_email].sort().join("_");
          const lastMsg = convLatest[cid];
          return {
            ...a,
            last_message: lastMsg?.message || (lastMsg?.image_url ? "📷 Photo" : (lastMsg?.audio_url ? "🎤 Voice message" : "")),
            last_message_date: lastMsg?.created_date,
            last_message_sender: lastMsg?.sender_email,
          };
        });

        return Response.json({ assignments: conversations, unreadMap: convUnread });
      }

      case 'getMessages': {
        const { conversationId } = payload;
        if (!conversationId) return Response.json({ error: 'conversationId is required' }, { status: 400 });
        const msgs = await filterAll(base44.asServiceRole.entities.ChatMessage, { conversation_id: conversationId }, "-created_date");
        msgs.reverse(); // newest-first → oldest-first for display
        return Response.json({ messages: msgs });
      }

      case 'sendMessage': {
        // Doctors (viewer role) may read conversations but never send.
        if (session.role === "viewer") {
          return Response.json({ error: 'Doctors have read-only access.' }, { status: 403 });
        }
        const { receiverEmail, conversationId, message, imageUrl, audioUrl, messageType, replyTo } = payload;
        if (!conversationId) return Response.json({ error: 'conversationId is required' }, { status: 400 });
        const msgData = {
          sender_email: doctorEmail,
          receiver_email: receiverEmail || "group",
          conversation_id: conversationId,
          message: message || undefined,
          message_type: messageType || "text",
        };
        if (imageUrl) msgData.image_url = imageUrl;
        if (audioUrl) msgData.audio_url = audioUrl;
        if (replyTo) msgData.reply_to = replyTo;
        const created = await base44.asServiceRole.entities.ChatMessage.create(msgData);
        if (receiverEmail) {
          await base44.asServiceRole.entities.Notification.create({
            user_email: receiverEmail,
            title: `New message from ${doctorEmail}`,
            message: (message || (imageUrl ? "📷 Photo" : (audioUrl ? "🎤 Voice message" : "New message"))).substring(0, 100),
            type: "info",
            related_patient_email: receiverEmail,
          }).catch(() => {});
          // Firebase push notification to the receiver's devices
          await sendPushToUser(
            base44,
            receiverEmail,
            `New message from ${doctorEmail}`,
            (message || (imageUrl ? "📷 Photo" : (audioUrl ? "🎤 Voice message" : "New message"))).substring(0, 100),
            { url: "/chat" }
          );
        }
        return Response.json({ success: true, message: created });
      }

      case 'markRead': {
        const { messageIds } = payload;
        if (!messageIds || !Array.isArray(messageIds)) return Response.json({ error: 'messageIds is required' }, { status: 400 });
        if (messageIds.length > 0) {
          await base44.asServiceRole.entities.ChatMessage.updateMany(
            { id: { $in: messageIds } },
            { $set: { is_read: true } }
          );
        }
        return Response.json({ success: true });
      }

      case 'getTemplates': {
        const templates = await base44.asServiceRole.entities.MessageTemplate.list('-created_date', 100);
        return Response.json({ templates });
      }

      case 'deleteMessage': {
        const { messageId } = payload;
        if (!messageId) return Response.json({ error: 'messageId is required' }, { status: 400 });
        const msgs = normalizeFilterResult(await base44.asServiceRole.entities.ChatMessage.filter({ id: messageId }));
        if (msgs.length === 0) return Response.json({ error: 'Message not found' }, { status: 404 });
        if (msgs[0].sender_email !== doctorEmail) return Response.json({ error: 'Not authorized' }, { status: 403 });
        await base44.asServiceRole.entities.ChatMessage.delete(messageId);
        return Response.json({ success: true });
      }

      case 'editMessage': {
        const { messageId, message: newMessage } = payload;
        if (!messageId) return Response.json({ error: 'messageId is required' }, { status: 400 });
        const msgs = normalizeFilterResult(await base44.asServiceRole.entities.ChatMessage.filter({ id: messageId }));
        if (msgs.length === 0) return Response.json({ error: 'Message not found' }, { status: 404 });
        if (msgs[0].sender_email !== doctorEmail) return Response.json({ error: 'Not authorized' }, { status: 403 });
        await base44.asServiceRole.entities.ChatMessage.update(messageId, { message: newMessage });
        return Response.json({ success: true });
      }

      // ── Health Coach: assign patients to doctors ──────────────────
      case 'getAssignOptions': {
        if (!canAssignPatients) {
          return Response.json({ error: 'Only Health Coaches can assign patients.' }, { status: 403 });
        }
        const [allUsers, activeAssignments] = await Promise.all([
          listAll(base44.asServiceRole.entities.User, '-created_date'),
          filterAll(base44.asServiceRole.entities.PatientDoctorAssignment, { status: 'active' }),
        ]);
        // A patient can be assigned to Health Coaches (doctor role) and to
        // read-only Doctors (viewer role), so both lists are returned.
        const toOption = (u) => ({ email: u.email, name: u.display_name || u.full_name || u.email });
        const coaches = allUsers.filter((u) => u.role === 'doctor').map(toOption);
        const doctors = allUsers.filter((u) => u.role === 'viewer').map(toOption);
        const patients = allUsers
          .filter((u) => u.role === 'patient' || u.role === 'user' || !u.role)
          .map((u) => ({
            email: u.email,
            name: u.display_name || u.full_name || u.email,
            phone: u.phone || '',
          }));
        const assignments = activeAssignments.map((a) => ({
          patient_email: a.patient_email,
          doctor_email: a.doctor_email,
        }));
        return Response.json({ coaches, doctors, patients, assignments });
      }

      case 'assignPatient': {
        if (!canAssignPatients) {
          return Response.json({ error: 'Only Health Coaches can assign patients.' }, { status: 403 });
        }
        const { patientEmail, doctorEmail } = payload;
        if (!patientEmail || !doctorEmail) {
          return Response.json({ error: 'patientEmail and doctorEmail are required' }, { status: 400 });
        }
        const result = await assignPatientToCoach(base44, {
          patientEmail,
          doctorEmail,
          assignedByLabel: 'your Health Coach',
          skipDoctorNotification: doctorEmail === session.user_email,
        });
        if (result.error) {
          return Response.json({ error: result.error }, { status: 400 });
        }
        return Response.json(result);
      }

      case 'logout': {
        const sessions = normalizeFilterResult(await base44.asServiceRole.entities.AdminSession.filter({ token: adminToken }));
        if (sessions[0]) {
          await base44.asServiceRole.entities.AdminSession.update(sessions[0].id, { is_active: false });
        }
        return Response.json({ success: true });
      }

      default:
        return Response.json({ error: 'Unknown action' }, { status: 400 });
    }
  } catch (error) {
    return Response.json({ error: error.message || 'Internal Server Error' }, { status: error.status || 500 });
  }
}