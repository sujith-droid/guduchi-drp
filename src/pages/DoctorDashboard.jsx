import { useState, useEffect, useCallback, useRef, useLayoutEffect } from "react";
import { base44 } from "@/api/base44Client";
import { Link } from "react-router-dom";
import { Users, Search, Clock, TrendingUp, TrendingDown, Minus, Send, Phone, AlertCircle, UserPlus } from "lucide-react";
import BulkMessageModal from "../components/BulkMessageModal";
import AssignPatientDialog from "../components/AssignPatientDialog";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import moment from "moment";
import { motion } from "framer-motion";
import { useAuth } from "@/lib/AuthContext";
import { usePullToRefresh } from "../hooks/usePullToRefresh";
import PullToRefreshIndicator from "../components/PullToRefreshIndicator";
import PagedList from "@/components/admin/PagedList";
import { invokeFunction } from "@/lib/invokeFunction";
import { isViewerRole } from "@/lib/roles";

export default function DoctorDashboard() {
  const { user } = useAuth();
  const [patients, setPatients] = useState([]);
  const [patientLogs, setPatientLogs] = useState({});
  // Latest reading date per patient (any age), so patients with older data
  // read as "Inactive" rather than "No Data".
  const [lastLogDates, setLastLogDates] = useState({});
  const [patientNames, setPatientNames] = useState({});
  const [patientPhones, setPatientPhones] = useState({});
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  // Whether this user may assign patients (Health Coach / admin), resolved by
  // the server so a session created before a role change still gets the option.
  const [canAssign, setCanAssign] = useState(false);

  useEffect(() => {
    if (user) loadData();
  }, [user]);

  const handleRefresh = useCallback(async () => {
    await loadData();
  }, [user]);

  const scrollRef = useRef(null);
  useLayoutEffect(() => {
    scrollRef.current = document.getElementById("main-scroll");
  }, []);
  const { pullDistance, isRefreshing } = usePullToRefresh(handleRefresh, { scrollRef });

  const loadData = async () => {
    const me = user;
    const isAdmin = me.role === "admin";

    // Use doctorApi getData (service role) so we get the real full_name from
    // the User entity instead of the possibly-stale patient_name on the
    // assignment record.
    const adminToken = localStorage.getItem("admin_session_token");
    let assignments = [], recentLogs = [], namesMap = {}, phonesMap = {}, lastDates = {};
    let assignAllowed = me.role === "doctor" || me.role === "admin";
    try {
      const data = await invokeFunction("doctorApi", { adminToken, action: "getData" });
      assignments = data.assignments || [];
      recentLogs = data.recentLogs || [];
      namesMap = data.patientNames || {};
      phonesMap = data.patientPhones || {};
      lastDates = data.lastLogDates || {};
      if (typeof data.canAssign === "boolean") assignAllowed = data.canAssign;
    } catch {
      // Fallback to direct SDK calls if the function invoke fails
      try {
        const query = isAdmin ? { status: "active" } : { doctor_email: me.email, status: "active" };
        assignments = await base44.entities.PatientDoctorAssignment.filter(query);
        recentLogs = await base44.entities.DailyLog.list("-date", 200);
      } catch (e) {
        console.error("DoctorDashboard loadData error:", e);
      }
    }
    setPatients(assignments);
    setPatientNames(namesMap);
    setPatientPhones(phonesMap);
    setLastLogDates(lastDates);
    setCanAssign(assignAllowed);

    // Load all recent logs in one batch query, then group by patient
    const sevenDaysAgo = moment().subtract(7, "days").format("YYYY-MM-DD");
    const patientEmails = new Set(assignments.map((a) => a.patient_email));
    const logsMap = {};
    for (const log of recentLogs) {
      if (!patientEmails.has(log.patient_email)) continue;
      if (log.date < sevenDaysAgo) continue;
      const email = log.patient_email;
      if (!logsMap[email]) logsMap[email] = [];
      if (logsMap[email].length < 7) logsMap[email].push(log);
    }
    setPatientLogs(logsMap);
    setLoading(false);
  };

  const getGlucoseReading = (log) => {
    const readings = [
      log.before_food_morning,
      log.after_food_morning,
      log.before_food_afternoon,
      log.after_food_afternoon,
      log.before_food_night,
      log.after_food_night,
      log.random_sugar,
      log.fasting_sugar,
      log.post_breakfast_sugar,
      log.post_dinner_sugar,
    ].filter((r) => r != null);
    if (readings.length === 0) return null;
    return readings.reduce((a, b) => a + b, 0) / readings.length;
  };

  const getStatus = (email) => {
    const logs = patientLogs[email] || [];
    const latestDate = lastLogDates[email] || logs[0]?.date;
    if (!latestDate) return { label: "No Data", color: "bg-gray-100 text-gray-600" };

    const daysSinceUpdate = moment().diff(moment(latestDate), "days");
    if (daysSinceUpdate > 2) return { label: "Inactive", color: "bg-red-100 text-red-700" };

    if (logs.length >= 2) {
      const avg1 = getGlucoseReading(logs[0]);
      const avg2 = getGlucoseReading(logs[1]);
      if (avg1 != null && avg2 != null) {
        if (avg1 < avg2 - 10) return { label: "Improving", color: "bg-emerald-100 text-emerald-700" };
        if (avg1 > avg2 + 20) return { label: "Needs Attention", color: "bg-orange-100 text-orange-700" };
      }
    }
    return { label: "Stable", color: "bg-blue-100 text-blue-700" };
  };

  const getStatusIcon = (label) => {
    if (label === "Improving") return TrendingDown;
    if (label === "Needs Attention") return TrendingUp;
    if (label === "Inactive") return AlertCircle;
    if (label === "No Data") return Users;
    return Minus;
  };

  const getPatientName = (p) => patientNames[p.patient_email] || p.patient_name || p.patient_email;

  const filteredPatients = patients.filter((p) => {
    const q = search.toLowerCase();
    const name = getPatientName(p).toLowerCase();
    const phone = (patientPhones[p.patient_email] || "").toLowerCase();
    return name.includes(q) || phone.includes(q);
  });

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="w-8 h-8 border-4 border-primary/20 border-t-primary rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-20 md:pb-6">
      <PullToRefreshIndicator pullDistance={pullDistance} isRefreshing={isRefreshing} />
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-heading font-bold">Patient Dashboard</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {patients.length} patient{patients.length !== 1 ? "s" : ""} assigned
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canAssign && (
            <button
              type="button"
              onClick={() => setAssignOpen(true)}
              aria-label="Assign a patient to a doctor"
              className="flex flex-1 items-center justify-center gap-2 bg-primary text-primary-foreground text-sm font-medium px-3 py-2 rounded-lg hover:bg-primary/90 transition-colors min-h-[44px] sm:flex-none sm:min-h-0"
            >
              <UserPlus className="h-4 w-4" /> Assign Patient
            </button>
          )}
          {/* Doctors are read-only — no bulk messaging */}
          {!isViewerRole(user?.role) && (
            <button
              type="button"
              onClick={() => setBulkModalOpen(true)}
              aria-label="Send a bulk message to patients"
              className="flex flex-1 items-center justify-center gap-2 bg-primary text-primary-foreground text-sm font-medium px-3 py-2 rounded-lg hover:bg-primary/90 transition-colors min-h-[44px] sm:flex-none sm:min-h-0"
            >
              <Send className="h-4 w-4" /> Bulk Message
            </button>
          )}
        </div>
      </div>
      <AssignPatientDialog
        open={assignOpen}
        onClose={() => setAssignOpen(false)}
        onAssigned={loadData}
      />
      <BulkMessageModal
        open={bulkModalOpen}
        onClose={() => setBulkModalOpen(false)}
        patients={patients}
        patientNames={patientNames}
        doctorEmail={user?.email}
      />

      {/* Search */}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input
          placeholder="Search patients..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-10"
        />
      </div>

      {/* Status Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {["Improving", "Stable", "Needs Attention", "Inactive", "No Data"].map((status) => {
          const count = patients.filter((p) => getStatus(p.patient_email).label === status).length;
          const StatusIcon = getStatusIcon(status);
          return (
            <div key={status} className="bg-card rounded-xl border border-border p-3 text-center">
              <StatusIcon className="h-4 w-4 mx-auto mb-1 text-muted-foreground" />
              <p className="text-lg font-bold font-heading">{count}</p>
              <p className="text-xs text-muted-foreground">{status}</p>
            </div>
          );
        })}
      </div>

      {/* Patient List */}
      <div className="space-y-2">
        {filteredPatients.length === 0 ? (
          <div className="text-center py-12 text-muted-foreground">
            <Users className="h-10 w-10 mx-auto mb-3 opacity-30" />
            <p className="text-sm">{search ? "No patients match your search" : "No patients assigned yet"}</p>
          </div>
        ) : (
          <PagedList key={search} items={filteredPatients} renderItem={(patient, i) => {
            const status = getStatus(patient.patient_email);
            const logs = patientLogs[patient.patient_email] || [];
            const lastLog = logs[0];
            const lastLogDate = lastLogDates[patient.patient_email] || lastLog?.date;

            return (
              <motion.div
                key={patient.id}
                initial={{ opacity: 0, y: 5 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(i, 8) * 0.04 }}
              >
                <Link
                  to={`/patient-detail?email=${encodeURIComponent(patient.patient_email)}&name=${encodeURIComponent(getPatientName(patient))}`}
                  className="block bg-card rounded-xl border border-border p-4 hover:border-primary/30 transition-colors"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className="h-10 w-10 rounded-full bg-primary/10 flex items-center justify-center text-primary font-semibold text-sm">
                        {getPatientName(patient)[0]?.toUpperCase()}
                      </div>
                      <div>
                         <p className="font-medium text-sm">{getPatientName(patient)}</p>
                         <div className="flex items-center gap-2 mt-0.5">
                           <Badge variant="outline" className={`text-xs px-1.5 py-0 ${status.color}`}>
                             {status.label}
                           </Badge>
                           {lastLogDate && (
                             <span className="text-xs text-muted-foreground flex items-center gap-1">
                               <Clock className="h-2.5 w-2.5" />
                               {moment(lastLogDate).fromNow()}
                             </span>
                           )}
                         </div>
                         {patientPhones[patient.patient_email] && (
                           <button
                             type="button"
                             onClick={(e) => {
                               e.stopPropagation();
                               e.preventDefault();
                               window.location.href = `tel:${patientPhones[patient.patient_email]}`;
                             }}
                             className="text-xs text-primary hover:underline mt-0.5 inline-flex items-center gap-1"
                           >
                             <Phone className="h-3 w-3" /> {patientPhones[patient.patient_email]}
                           </button>
                         )}
                       </div>
                    </div>
                    {lastLog?.fasting_sugar && (
                      <div className="text-right">
                        <p className="text-xs text-muted-foreground">Fasting</p>
                        <p className="font-bold text-sm">{lastLog.fasting_sugar}</p>
                      </div>
                    )}
                  </div>
                </Link>
              </motion.div>
            );
          }} />
        )}
      </div>
    </div>
  );
}