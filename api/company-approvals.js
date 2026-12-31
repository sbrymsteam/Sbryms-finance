const {
  FieldValue,
  applyPushCors,
  authenticateRequest,
  getAdminServices
} = require('./_push-common');

const ADMIN_EMAIL = 'sbrymsteam@gmail.com';
const DEPOSIT_FINE_PER_DAY = 5;
const LOAN_PAYMENT_METHODS = ['cash', 'bkash', 'nagad', 'rocket', 'upay', 'card', 'bank'];

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function serializeValue(value) {
  if (value && typeof value.toDate === 'function') return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(serializeValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serializeValue(item)]));
  }
  return value;
}

function roleRef(db, roleKey) {
  return db.collection('company_role_state').doc(roleKey);
}

function defaultDepositFee(year) {
  const numericYear = Number(year);
  if (numericYear === 2027) return 150;
  if (numericYear >= 2022 && numericYear <= 2024) return 50;
  return 100;
}

function readDepositFeeSchedule(snapshot, year) {
  const data = snapshot.exists ? snapshot.data() || {} : {};
  const defaultFee = Number(data.defaultFee);
  const monthlyFees = {};
  Object.entries(data.monthlyFees || {}).forEach(([month, fee]) => {
    const monthNumber = Number(month);
    const amount = Number(fee);
    if (Number.isInteger(monthNumber) && monthNumber >= 1 && monthNumber <= 12
      && Number.isInteger(amount) && amount > 0 && amount <= 100000) {
      monthlyFees[monthNumber] = amount;
    }
  });
  return {
    year,
    defaultFee: Number.isInteger(defaultFee) && defaultFee > 0 && defaultFee <= 100000
      ? defaultFee
      : defaultDepositFee(year),
    monthlyFees
  };
}

function hasRole(roleSnapshot, uid) {
  return roleSnapshot.exists && String(roleSnapshot.data().holder?.uid || '') === uid;
}

function asDate(value) {
  if (value && typeof value.toDate === 'function') return value.toDate();
  if (value instanceof Date) return value;
  const parsed = value ? new Date(value) : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null;
}

function loanDueAt(request) {
  const savedDueAt = asDate(request.loanDueAt);
  if (savedDueAt) return savedDueAt;
  const approvedAt = asDate(request.loanApprovedAt || request.reviewedAt || request.createdAt);
  const durationDays = Number(request.loanDurationDays) || 30;
  return approvedAt && Number.isInteger(durationDays) && durationDays > 0
    ? new Date(approvedAt.getTime() + durationDays * 86400000)
    : null;
}

function overdueLoan(request, now = new Date()) {
  const dueAt = loanDueAt(request);
  if (!dueAt || request.loanStatus === 'Paid' || now <= dueAt) return null;
  const daysLate = Math.ceil((now.getTime() - dueAt.getTime()) / 86400000);
  const principal = Math.max(0, Number(request.amount) || 0);
  const rate = Math.max(0, Number(request.lateFeeRatePerDay) || 1);
  const fine = Math.round(principal * rate * daysLate) / 100;
  return { dueAt, daysLate, fine, total: principal + fine };
}

function periodLabel(record) {
  const month = Number(record.month);
  const year = Number(record.year);
  const monthName = Number.isInteger(month) && month >= 1 && month <= 12
    ? new Intl.DateTimeFormat('bn-BD', { month: 'long', timeZone: 'Asia/Dhaka' }).format(new Date(Date.UTC(year, month - 1, 15)))
    : '';
  return `${monthName}${year ? ` ${year}` : ''} (${String(record.dateRange || '')})`.trim();
}

async function getOutstandingDepositFines(db, uid) {
  const snapshot = await db.collection('deposit_period_details').where('userId', '==', uid).get();
  return snapshot.docs.flatMap(document => {
    const record = document.data() || {};
    if (record.status === 'Paid') return [];
    const dueParts = String(record.dueDate || '').split('-').map(Number);
    let daysLate = Math.max(0, Number(record.daysLate) || 0);
    if (dueParts.length === 3 && dueParts.every(Number.isInteger)) {
      const todayParts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit'
      }).formatToParts(new Date());
      const todayValues = Object.fromEntries(todayParts.map(part => [part.type, part.value]));
      const today = Date.UTC(Number(todayValues.year), Number(todayValues.month) - 1, Number(todayValues.day));
      const due = Date.UTC(dueParts[0], dueParts[1] - 1, dueParts[2]);
      daysLate = Math.max(daysLate, Math.floor((today - due) / 86400000));
    }
    const fine = Math.max(Number(record.fine) || 0, daysLate > 0 ? daysLate * DEPOSIT_FINE_PER_DAY : 0);
    return fine > 0 ? [{
      period: periodLabel(record),
      daysLate,
      fine
    }] : [];
  });
}

async function getApprovedLoans(db, uid) {
  const snapshot = await db.collection('company_requests').where('userId', '==', uid).get();
  return snapshot.docs
    .map(document => ({ id: document.id, ...document.data() }))
    .filter(request => request.type === 'loan_borrow' && request.status === 'Approved');
}

async function syncLoanEligibility(db, uid, loans) {
  const outstanding = loans
    .filter(loan => loan.loanStatus !== 'Paid')
    .map(loan => ({ id: loan.id, dueAt: loanDueAt(loan) }))
    .filter(loan => loan.dueAt)
    .sort((left, right) => left.dueAt - right.dueAt);
  const state = {
    userId: uid,
    hasUnpaidLoan: outstanding.length > 0,
    updatedAt: FieldValue.serverTimestamp()
  };
  if (outstanding.length) {
    state.earliestUnpaidLoanDueAt = outstanding[0].dueAt;
    state.earliestUnpaidLoanRequestId = outstanding[0].id;
  } else {
    state.earliestUnpaidLoanDueAt = FieldValue.delete();
    state.earliestUnpaidLoanRequestId = FieldValue.delete();
  }
  await db.collection('member_financial_status').doc(uid).set(state, { merge: true });
  return outstanding;
}

async function getMemberEligibility(db, uid) {
  const [depositFines, loans] = await Promise.all([
    getOutstandingDepositFines(db, uid),
    getApprovedLoans(db, uid)
  ]);
  const unpaidLoans = await syncLoanEligibility(db, uid, loans);
  const overdueLoans = loans.flatMap(loan => {
    const overdue = overdueLoan(loan);
    return overdue ? [{
      requestId: loan.id,
      amount: overdue.total,
      daysLate: overdue.daysLate
    }] : [];
  });
  return {
    depositFines,
    overdueLoans,
    hasDepositFine: depositFines.length > 0,
    hasOverdueLoan: overdueLoans.length > 0,
    hasUnpaidLoan: unpaidLoans.length > 0
  };
}

function monthNumber(detail, fallback) {
  const numericMonth = Number(detail.month);
  if (numericMonth >= 1 && numericMonth <= 12) return numericMonth;
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const index = names.indexOf(String(detail.date || '').split(' ')[0]);
  return index >= 0 ? index + 1 : Number(fallback);
}

async function getDepositYearSummary(db) {
  const now = new Date();
  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth() + 1;
  const [periods, periodDetails, payments] = await Promise.all([
    db.collection('deposit_periods').get(),
    db.collection('deposit_period_details').get(),
    db.collection('payments').where('status', '==', 'Paid').get()
  ]);
  const totalsByYear = new Map();
  const finesByYear = new Map();
  const currentMonthByYear = new Map();
  const knownPeriods = new Set();
  const addYear = year => {
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return false;
    if (!totalsByYear.has(year)) totalsByYear.set(year, 0);
    if (!finesByYear.has(year)) finesByYear.set(year, 0);
    if (!currentMonthByYear.has(year)) currentMonthByYear.set(year, 0);
    return true;
  };
  const periodKey = (identity, year, month, range) => `${identity}|${year}|${month}|${range}`;

  periodDetails.forEach(document => {
    const record = document.data() || {};
    if (String(record.status || '').trim().toLowerCase() !== 'paid') return;
    const year = Number(record.year);
    const month = Number(record.month);
    if (!addYear(year) || !Number.isInteger(month) || month < 1 || month > 12) return;

    const fee = Number(record.fee) || 0;
    const fine = Number(record.fine) || 0;
    const amount = fee + fine || Number(record.total) || 0;
    const identity = String(record.profileEmail || '').trim().toLowerCase();
    const range = String(record.dateRange || '').includes('16') ? '16-end' : '1-15';
    if (identity) knownPeriods.add(periodKey(identity, year, month, range));
    totalsByYear.set(year, totalsByYear.get(year) + amount);
    finesByYear.set(year, finesByYear.get(year) + fine);
    if (year === currentYear && month === currentMonth) {
      currentMonthByYear.set(year, currentMonthByYear.get(year) + amount);
    }
  });

  periods.forEach(document => {
    const record = document.data() || {};
    const idParts = document.id.match(/^(.*)_(\d{4})_(\d{1,2})_(1-15|16-end)$/);
    const year = Number(record.year || (idParts && idParts[2]));
    if (!addYear(year)) return;
    if (String(record.status || '').trim().toLowerCase() !== 'paid') return;

    const month = Number(record.month || (idParts && idParts[3]));
    const range = String(record.dateRange || (idParts && idParts[4]) || '1-15');
    const identity = String(record.profileEmail || (idParts && idParts[1]) || '').trim().toLowerCase();
    const key = month >= 1 && month <= 12 && identity
      ? periodKey(identity, year, month, range)
      : '';
    if (key && knownPeriods.has(key)) return;
    if (key) knownPeriods.add(key);
    const hasFeeBreakdown = record.fee != null || record.fine != null;
    const fee = Number(record.fee) || 0;
    const fine = Number(record.fine) || 0;
    const amount = hasFeeBreakdown ? fee + fine : Number(record.total) || 0;
    totalsByYear.set(year, totalsByYear.get(year) + amount);
    finesByYear.set(year, finesByYear.get(year) + fine);
    if (year === currentYear && month === currentMonth) {
      currentMonthByYear.set(year, currentMonthByYear.get(year) + amount);
    }
  });

  payments.forEach(document => {
    const payment = document.data() || {};
    const sourceDetails = Array.isArray(payment.coveredDueDetails) && payment.coveredDueDetails.length
      ? payment.coveredDueDetails
      : [payment];
    const identity = String(payment.profileEmail || payment.profile || '').trim().toLowerCase();
    sourceDetails.forEach((detail, index) => {
      const year = Number(detail.year) || Number(payment.year);
      const month = monthNumber(detail, payment.month);
      if (!addYear(year) || !Number.isInteger(month) || month < 1 || month > 12) return;
      const range = String(detail.dateRange || detail.date || payment.dateRange || '').includes('16')
        ? '16-end'
        : '1-15';
      const key = identity ? periodKey(identity, year, month, range) : '';
      if (key && knownPeriods.has(key)) return;
      if (key) knownPeriods.add(key);

      const hasFeeBreakdown = detail.fee != null || detail.fine != null;
      const fee = Number(detail.fee) || Number(payment.fee) || 0;
      const fine = Number(detail.fine) || Number(payment.fine) || 0;
      const amount = hasFeeBreakdown
        ? fee + fine
        : sourceDetails.length === 1
          ? (Number(payment.fee) || 0) + (Number(payment.fine) || 0) || Number(payment.total) || 0
          : 0;
      totalsByYear.set(year, totalsByYear.get(year) + amount);
      finesByYear.set(year, finesByYear.get(year) + fine);
      if (year === currentYear && month === currentMonth) {
        currentMonthByYear.set(year, currentMonthByYear.get(year) + amount);
      }
    });
  });

  return Array.from(totalsByYear.entries())
    .sort((left, right) => right[0] - left[0])
    .map(([year, total]) => ({
      year,
      total,
      fine: finesByYear.get(year) || 0,
      currentMonthTotal: currentMonthByYear.get(year) || 0
    }));
}

function finalizedDetails(payment, approvedAt, status, feeSchedules = new Map()) {
  const sourceDetails = Array.isArray(payment.coveredDueDetails) ? payment.coveredDueDetails : [];
  const rawDetails = sourceDetails.length ? sourceDetails : [{
    year: payment.year,
    month: payment.month,
    dateRange: payment.dateRange,
    fee: payment.fee,
    fine: payment.fine
  }];
  const paidDay = new Date(approvedAt.getFullYear(), approvedAt.getMonth(), approvedAt.getDate());
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  return rawDetails.map(detail => {
    const year = Number(detail.year) || Number(payment.year);
    const month = monthNumber(detail, payment.month);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      throw httpError(400, 'Payment period details are invalid.');
    }
    const dateRange = String(detail.dateRange || payment.dateRange || '1-15');
    const startDay = dateRange === '16-end' ? 16 : 1;
    const dueDay = dateRange === '16-end' ? new Date(year, month, 0).getDate() : 15;
    const dueDate = new Date(year, month - 1, dueDay);
    const lateDays = status === 'Paid' && paidDay > dueDate
      ? Math.floor((paidDay - dueDate) / 86400000)
      : 0;
    const schedule = feeSchedules.get(year);
    const configuredFee = Number(schedule?.monthlyFees?.[month])
      || Number(schedule?.defaultFee)
      || defaultDepositFee(year);
    const fee = configuredFee;
    const fine = status === 'Paid' ? lateDays * 5 : Math.max(0, Number(detail.fine) || 0);
    const periodStart = new Date(year, month - 1, startDay);

    return {
      ...detail,
      year,
      month,
      date: String(detail.date || `${monthNames[month - 1]} ${dateRange === '16-end' ? '16-end' : '1-15'}`),
      dateRange,
      fee,
      fine,
      daysLate: lateDays,
      status,
      paidAt: status === 'Paid' ? approvedAt.toISOString() : '',
      star: status !== 'Paid' ? '' : lateDays ? 'cross' : paidDay < periodStart ? 2 : 1
    };
  });
}

module.exports = async function companyApprovals(req, res) {
  if (!applyPushCors(req, res)) {
    res.status(403).json({ error: 'Origin is not allowed.' });
    return;
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({ error: 'Method not allowed.' });
    return;
  }

  try {
    const services = getAdminServices();
    const user = await authenticateRequest(req, services.auth);
    if (!user) throw httpError(401, 'Sign-in is required.');

    const db = services.db;
    const action = String(req.body?.action || '');
    const uid = String(user.uid || '');

    if (action === 'getDepositFeeSchedule') {
      const year = Number(req.body?.year);
      if (!Number.isInteger(year) || year < 2022 || year > 2100) {
        throw httpError(400, 'Choose a valid deposit fee year.');
      }
      const snapshot = await db.collection('deposit_fee_schedules').doc(String(year)).get();
      return res.status(200).json({
        ok: true,
        ...readDepositFeeSchedule(snapshot, year)
      });
    }

    if (action === 'getDepositYearSummary') {
      const yearlyTotals = await getDepositYearSummary(db);
      return res.status(200).json({ ok: true, yearlyTotals });
    }

    if (action === 'saveDepositFeeSchedule') {
      const year = Number(req.body?.year);
      const defaultFee = Number(req.body?.defaultFee);
      const requestedMonthlyFees = req.body?.monthlyFees;
      if (!Number.isInteger(year) || year < 2022 || year > 2100
        || !Number.isInteger(defaultFee) || defaultFee < 1 || defaultFee > 100000
        || !requestedMonthlyFees || typeof requestedMonthlyFees !== 'object' || Array.isArray(requestedMonthlyFees)) {
        throw httpError(400, 'Enter a valid year and deposit fee schedule.');
      }
      const monthlyFees = {};
      Object.entries(requestedMonthlyFees).forEach(([month, fee]) => {
        const monthNumber = Number(month);
        const amount = Number(fee);
        if (!Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12
          || !Number.isInteger(amount) || amount < 1 || amount > 100000) {
          throw httpError(400, 'Monthly deposit fees must be whole amounts between ৳1 and ৳100,000.');
        }
        monthlyFees[monthNumber] = amount;
      });
      const scheduleRef = db.collection('deposit_fee_schedules').doc(String(year));
      await db.runTransaction(async transaction => {
        const roleSnapshot = await transaction.get(roleRef(db, 'ceo'));
        if (!hasRole(roleSnapshot, uid)) throw httpError(403, 'Only the current CEO can set deposit fees.');
        transaction.set(scheduleRef, {
          year,
          defaultFee,
          monthlyFees,
          updatedBy: String(user.email || '').trim().toLowerCase(),
          updatedAt: FieldValue.serverTimestamp()
        });
      });
      return res.status(200).json({
        ok: true,
        year,
        defaultFee,
        monthlyFees
      });
    }

    if (action === 'getDashboard') {
      const [ceoRole, managerRole] = await Promise.all([
        roleRef(db, 'ceo').get(),
        roleRef(db, 'manager').get()
      ]);
      const isCeo = hasRole(ceoRole, uid);
      const isManager = hasRole(managerRole, uid);
      const [requestSnapshot, paymentSnapshot, loanRepaymentSnapshot, approvedRequests, rejectedRequests, paidPayments, failedPayments] = await Promise.all([
        isCeo ? db.collection('company_requests').where('status', '==', 'Pending').limit(100).get() : Promise.resolve(null),
        isManager ? db.collection('payments').where('status', '==', 'Pending Confirmation').limit(100).get() : Promise.resolve(null),
        isManager ? db.collection('loan_repayments').where('status', '==', 'Pending Confirmation').limit(100).get() : Promise.resolve(null),
        db.collection('company_requests').where('status', '==', 'Approved').limit(50).get(),
        db.collection('company_requests').where('status', '==', 'Rejected').limit(50).get(),
        db.collection('payments').where('status', '==', 'Paid').limit(50).get(),
        db.collection('payments').where('status', '==', 'Failed Payment').limit(50).get()
      ]);
      const pendingPayments = paymentSnapshot
        ? paymentSnapshot.docs.map(document => ({ id: document.id, ...document.data() }))
        : [];
      const pendingPaymentYears = Array.from(new Set(pendingPayments.flatMap(payment => {
        const details = Array.isArray(payment.coveredDueDetails) && payment.coveredDueDetails.length
          ? payment.coveredDueDetails
          : [payment];
        return details.map(detail => Number(detail.year) || Number(payment.year))
          .filter(year => Number.isInteger(year) && year >= 2022 && year <= 2100);
      })));
      const pendingFeeScheduleSnapshots = await Promise.all(pendingPaymentYears.map(year =>
        db.collection('deposit_fee_schedules').doc(String(year)).get()
      ));
      const pendingFeeSchedules = new Map(pendingFeeScheduleSnapshots
        .filter(snapshot => snapshot.exists)
        .map(snapshot => [Number(snapshot.id), snapshot.data() || {}]));
      const reviewedPendingPayments = pendingPayments.map(payment => {
        const details = finalizedDetails(payment, new Date(), 'Pending Confirmation', pendingFeeSchedules);
        const fee = details.reduce((sum, detail) => sum + detail.fee, 0);
        const fine = details.reduce((sum, detail) => sum + detail.fine, 0);
        return { ...serializeValue(payment), fee, fine, total: fee + fine };
      });
      const statusRows = (snapshots, category) => snapshots.flatMap(snapshot => snapshot.docs.map(document => {
        const record = document.data();
        return {
          id: document.id,
          name: String(category === 'ceo' ? record.name || 'Community member' : record.profileName || 'Community member'),
          type: category === 'ceo' ? String(record.type || '') : 'deposit_payment',
          status: String(record.status || ''),
          reviewedAt: serializeValue(record.reviewedAt || null)
        };
      })).sort((left, right) => String(right.reviewedAt || '').localeCompare(String(left.reviewedAt || '')));
      return res.status(200).json({
        ok: true,
        isCeo,
        isManager,
        requests: requestSnapshot ? requestSnapshot.docs.map(document => ({
          id: document.id,
          ...serializeValue(document.data())
        })) : [],
        payments: reviewedPendingPayments,
        loanRepayments: loanRepaymentSnapshot ? loanRepaymentSnapshot.docs.map(document => ({
          id: document.id,
          ...serializeValue(document.data())
        })) : [],
        statuses: {
          ceo: statusRows([approvedRequests, rejectedRequests], 'ceo'),
          manager: statusRows([paidPayments, failedPayments], 'manager')
        },
        ceoHolder: String(ceoRole.data()?.holder?.name || '')
      });
    }

    if (action === 'getFinancialEligibility') {
      const eligibility = await getMemberEligibility(db, uid);
      return res.status(200).json({
        ok: true,
        canApplyForLoan: !eligibility.hasDepositFine && !eligibility.hasOverdueLoan,
        canPayDeposit: !eligibility.hasOverdueLoan,
        depositFines: eligibility.depositFines,
        overdueLoans: eligibility.overdueLoans
      });
    }

    if (action === 'submitLoanApplication') {
      const amount = Number(req.body?.amount);
      const durationDays = Number(req.body?.durationDays);
      const disbursementPhone = String(req.body?.disbursementPhone || '').trim().replace(/[\s-]/g, '');
      if (![500, 1000].includes(amount)
        || ![7, 10, 15, 30].includes(durationDays)
        || !/^(?:\+?88)?01[3-9][0-9]{8}$/.test(disbursementPhone)) {
        throw httpError(400, 'Choose an allowed loan amount and repayment period and enter a valid Bangladesh mobile number.');
      }
      const email = String(user.email || '').trim().toLowerCase();
      if (!email) throw httpError(400, 'A verified account email is required.');
      const eligibility = await getMemberEligibility(db, uid);
      const existingRequests = await db.collection('company_requests')
        .where('userId', '==', uid)
        .where('type', '==', 'loan_borrow')
        .get();
      const hasPendingApplication = existingRequests.docs.some(document => {
        const request = document.data() || {};
        return request.status === 'Pending'
          || (request.status === 'Approved' && request.loanStatus !== 'Paid');
      });
      if (hasPendingApplication) {
        throw httpError(409, 'আপনার আগে একটি loan আবেদন/running loan আছে। এটি CEO-approved হয়ে পরিশোধ করা ও Manager confirmation পাওয়া পর্যন্ত নতুন আবেদন করা যাবে না।');
      }
      if (eligibility.hasDepositFine) {
        const firstFine = eligibility.depositFines[0];
        throw httpError(409, `আগে ${firstFine.period} deposit-এর জরিমানা ৳${firstFine.fine} পরিশোধ করে Manager confirmation নিন; তারপর নতুন loan আবেদন করতে পারবেন।`);
      }
      if (eligibility.hasUnpaidLoan) {
        throw httpError(409, 'আপনার আগে থেকে একটি running loan আছে। loanটি সম্পূর্ণ পরিশোধ ও Manager confirmation না পাওয়া পর্যন্ত নতুন loan আবেদন করা যাবে না।');
      }
      if (eligibility.hasOverdueLoan) {
        const firstLoan = eligibility.overdueLoans[0];
        throw httpError(409, `আপনার loan ${firstLoan.daysLate} দিন overdue; ৳${firstLoan.amount} loan পরিশোধ করে Manager confirmation নিন, তারপর নতুন loan আবেদন করতে পারবেন।`);
      }
      const [profileSnapshot, ceoRole] = await Promise.all([
        db.collection('users').doc(uid).get(),
        roleRef(db, 'ceo').get()
      ]);
      const profile = profileSnapshot.exists ? profileSnapshot.data() : {};
      const name = String(profile.name || user.displayName || email.split('@')[0]).slice(0, 100);
      const ceoUid = String(ceoRole.data()?.holder?.uid || '');
      if (!ceoUid) {
        throw httpError(409, 'বর্তমানে কোনো CEO নেই। CEO নির্বাচিত হলে তবেই loan আবেদন পাঠানো যাবে।');
      }
      const ceo = await services.auth.getUser(ceoUid);
      const ceoEmail = String(ceo.email || '').trim().toLowerCase();
      if (!ceoEmail) {
        throw httpError(409, 'বর্তমান CEO-এর verified email পাওয়া যায়নি।');
      }
      const requestRef = db.collection('company_requests').doc();
      const notificationRef = db.collection('notifications').doc();
      const durationLabel = durationDays === 30 ? '1 month' : `${durationDays} days`;
      const title = `Loan request · ৳${amount} · ${durationLabel}`;
      const description = `Applicant requests ৳${amount} to mobile number ${disbursementPhone}, with repayment due within ${durationLabel} of disbursement. Late fee: 1% of unpaid balance per day after the due date until paid.`;
      const batch = db.batch();
      batch.set(requestRef, {
        userId: uid,
        email,
        name,
        type: 'loan_borrow',
        title,
        amount,
        description,
        loanDurationDays: durationDays,
        disbursementPhone,
        lateFeeRatePerDay: 1,
        status: 'Pending',
        createdAt: FieldValue.serverTimestamp()
      });
      batch.set(notificationRef, {
        to: ceoEmail,
        subject: `CEO loan approval request · ৳${amount}`,
        message: `${name} (${email}) requested ৳${amount} for ${durationLabel}. Review the application in Approval.`,
        type: 'company_approval_request',
        requestId: requestRef.id,
        read: false,
        createdAt: FieldValue.serverTimestamp()
      });
      await batch.commit();
      return res.status(201).json({ ok: true, requestId: requestRef.id, ceoEmail });
    }

    const note = String(req.body?.note || '').trim().slice(0, 500);
    if (action === 'reviewRequest') {
      const requestId = String(req.body?.requestId || '');
      const decision = String(req.body?.decision || '');
      if (!requestId || !['Approved', 'Rejected'].includes(decision)) {
        throw httpError(400, 'A request and valid decision are required.');
      }
      const requestRef = db.collection('company_requests').doc(requestId);
      const notificationRef = db.collection('notifications').doc();
      let approvedLoan = null;
      await db.runTransaction(async transaction => {
        const [roleSnapshot, requestSnapshot] = await transaction.getAll(roleRef(db, 'ceo'), requestRef);
        if (!hasRole(roleSnapshot, uid)) throw httpError(403, 'Only the current CEO can review company requests.');
        if (!requestSnapshot.exists || requestSnapshot.data().status !== 'Pending') {
          throw httpError(409, 'This request is no longer pending.');
        }
        const request = requestSnapshot.data();
        const borrowerUid = String(request.userId || '');
        if (!borrowerUid) throw httpError(400, 'The request does not have a linked member account.');
        const financialStatusRef = db.collection('member_financial_status').doc(borrowerUid);
        const financialStatusSnapshot = await transaction.get(financialStatusRef);
        const reviewFields = {
          status: decision,
          reviewedAt: FieldValue.serverTimestamp(),
          reviewedBy: String(user.email || '').trim().toLowerCase(),
          reviewNote: note
        };
        if (decision === 'Approved' && request.type === 'loan_borrow') {
          const durationDays = [7, 10, 15, 30].includes(Number(request.loanDurationDays))
            ? Number(request.loanDurationDays)
            : 30;
          const dueAt = new Date(Date.now() + durationDays * 86400000);
          approvedLoan = { ...request, id: requestId, loanDurationDays: durationDays, loanDueAt: dueAt };
          Object.assign(reviewFields, {
            loanStatus: 'Active',
            loanApprovedAt: FieldValue.serverTimestamp(),
            loanDueAt: dueAt,
            loanRepaymentStatus: ''
          });
          const previousDueAt = asDate(financialStatusSnapshot.data()?.earliestUnpaidLoanDueAt);
          const currentDueAt = previousDueAt && previousDueAt < dueAt ? previousDueAt : dueAt;
          const currentDueId = previousDueAt && previousDueAt < dueAt
            ? String(financialStatusSnapshot.data()?.earliestUnpaidLoanRequestId || '')
            : requestId;
          transaction.set(financialStatusRef, {
            userId: String(request.userId || ''),
            hasUnpaidLoan: true,
            earliestUnpaidLoanDueAt: currentDueAt,
            earliestUnpaidLoanRequestId: currentDueId,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
        }
        transaction.update(requestRef, reviewFields);
        transaction.set(notificationRef, {
          to: String(request.email || '').trim().toLowerCase(),
          subject: `CEO ${decision.toLowerCase()}: ${String(request.title || 'Request')}`,
          message: `CEO ${decision.toLowerCase()} your request "${String(request.title || '')}" for ৳${Number(request.amount || 0).toLocaleString('en-BD')}.${note ? ` Note: ${note}` : ''}`,
          type: 'company_approval_result',
          requestId,
          read: false,
          createdAt: FieldValue.serverTimestamp()
        });
      });
      if (approvedLoan) {
        const loans = await getApprovedLoans(db, String(approvedLoan.userId || ''));
        await syncLoanEligibility(db, String(approvedLoan.userId || ''), loans);
      }
      return res.status(200).json({ ok: true, message: `Request ${decision.toLowerCase()}.` });
    }

    if (action === 'submitLoanRepayment') {
      const requestId = String(req.body?.requestId || '');
      const paymentMethod = String(req.body?.paymentMethod || '');
      const transactionId = String(req.body?.transactionId || '').trim().slice(0, 120);
      if (!requestId || !LOAN_PAYMENT_METHODS.includes(paymentMethod)) {
        throw httpError(400, 'Choose an approved loan and a valid repayment method.');
      }
      if (paymentMethod !== 'cash' && !transactionId) {
        throw httpError(400, 'Enter the transaction/reference number for this payment method.');
      }
      const requestRef = db.collection('company_requests').doc(requestId);
      const repaymentRef = db.collection('loan_repayments').doc();
      const notificationRef = db.collection('notifications').doc();
      const managerSnapshot = await roleRef(db, 'manager').get();
      const managerUid = String(managerSnapshot.data()?.holder?.uid || '');
      let managerEmail = ADMIN_EMAIL;
      if (managerUid) {
        const manager = await services.auth.getUser(managerUid);
        managerEmail = String(manager.email || '').trim().toLowerCase() || ADMIN_EMAIL;
      }
      let repayment = null;
      await db.runTransaction(async transaction => {
        const requestSnapshot = await transaction.get(requestRef);
        if (!requestSnapshot.exists) throw httpError(404, 'Loan application not found.');
        const loan = requestSnapshot.data();
        if (String(loan.userId || '') !== uid || loan.type !== 'loan_borrow' || loan.status !== 'Approved') {
          throw httpError(403, 'Only your approved loan can be repaid here.');
        }
        if (loan.loanStatus === 'Paid') throw httpError(409, 'This loan is already paid.');
        if (loan.loanRepaymentStatus === 'Pending Confirmation') {
          throw httpError(409, 'A repayment for this loan is already awaiting Manager confirmation.');
        }
        const now = new Date();
        const overdue = overdueLoan(loan, now);
        const amount = overdue ? overdue.total : Math.max(0, Number(loan.amount) || 0);
        if (amount <= 0) throw httpError(409, 'This loan has no outstanding balance.');
        repayment = {
          requestId,
          userId: uid,
          email: String(user.email || '').trim().toLowerCase(),
          name: String(loan.name || ''),
          principal: Number(loan.amount) || 0,
          fine: overdue ? overdue.fine : 0,
          daysLate: overdue ? overdue.daysLate : 0,
          amount,
          paymentMethod,
          transactionId,
          status: 'Pending Confirmation',
          createdAt: FieldValue.serverTimestamp()
        };
        transaction.update(requestRef, { loanRepaymentStatus: 'Pending Confirmation' });
        transaction.create(repaymentRef, repayment);
        transaction.set(notificationRef, {
          to: managerEmail,
          subject: `Loan repayment confirmation · ৳${amount}`,
          message: `${repayment.name || repayment.email} submitted ৳${amount} for loan ${requestId}. Method: ${paymentMethod}; reference: ${transactionId || 'Cash'}.`,
          type: 'loan_repayment_confirmation',
          requestId,
          repaymentId: repaymentRef.id,
          read: false,
          createdAt: FieldValue.serverTimestamp()
        });
      });
      return res.status(201).json({ ok: true, repaymentId: repaymentRef.id, managerEmail, amount: repayment.amount });
    }

    if (action === 'reviewLoanRepayment') {
      const repaymentId = String(req.body?.repaymentId || '');
      const decision = String(req.body?.decision || '');
      if (!repaymentId || !['Paid', 'Failed Payment'].includes(decision)) {
        throw httpError(400, 'A loan repayment and valid decision are required.');
      }
      const repaymentRef = db.collection('loan_repayments').doc(repaymentId);
      const notificationRef = db.collection('notifications').doc();
      await db.runTransaction(async transaction => {
        const repaymentSnapshot = await transaction.get(repaymentRef);
        if (!repaymentSnapshot.exists) throw httpError(404, 'Loan repayment not found.');
        const repaymentData = repaymentSnapshot.data();
        const requestRef = db.collection('company_requests').doc(String(repaymentData.requestId || ''));
        const [roleSnapshot, requestSnapshot] = await transaction.getAll(roleRef(db, 'manager'), requestRef);
        if (!hasRole(roleSnapshot, uid)) throw httpError(403, 'Only the current Manager can confirm loan repayments.');
        if (repaymentData.status !== 'Pending Confirmation') {
          throw httpError(409, 'This loan repayment is no longer awaiting confirmation.');
        }
        if (!requestSnapshot.exists || requestSnapshot.data().loanStatus === 'Paid') {
          throw httpError(409, 'This loan is already paid or no longer available.');
        }
        const loan = requestSnapshot.data();
        transaction.update(repaymentRef, {
          status: decision,
          reviewedAt: FieldValue.serverTimestamp(),
          reviewedBy: String(user.email || '').trim().toLowerCase(),
          reviewNote: note
        });
        transaction.update(requestRef, {
          loanStatus: decision === 'Paid' ? 'Paid' : 'Active',
          loanRepaymentStatus: decision === 'Paid' ? 'Paid' : 'Failed Payment',
          ...(decision === 'Paid' ? { loanPaidAt: FieldValue.serverTimestamp() } : {})
        });
        transaction.set(notificationRef, {
          to: String(repaymentData.email || '').trim().toLowerCase(),
          subject: decision === 'Paid' ? 'Loan repayment confirmed' : 'Loan repayment could not be confirmed',
          title: decision === 'Paid' ? 'আপনার loan payment সফল হয়েছে' : 'Loan repayment rejected',
          message: decision === 'Paid'
            ? `আপনার ৳${Number(repaymentData.amount || 0).toLocaleString('en-BD')} loan repayment সফলভাবে confirm হয়েছে। এখন আপনার loan payment সম্পূর্ণ হয়েছে।${note ? ` Note: ${note}` : ''}`
            : `Manager আপনার loan repayment confirm করতে পারেননি.${note ? ` কারণ: ${note}` : ''}`,
          type: decision === 'Paid' ? 'loan_repayment_paid' : 'loan_repayment_failed',
          repaymentId,
          requestId: requestRef.id,
          read: false,
          createdAt: FieldValue.serverTimestamp()
        });
      });
      const repaymentSnapshot = await repaymentRef.get();
      const borrowerUid = String(repaymentSnapshot.data()?.userId || '');
      const loans = await getApprovedLoans(db, borrowerUid);
      await syncLoanEligibility(db, borrowerUid, loans);
      return res.status(200).json({ ok: true, message: decision === 'Paid' ? 'Loan repayment confirmed.' : 'Loan repayment rejected.' });
    }

    if (action === 'reviewPayment') {
      const paymentId = String(req.body?.paymentId || '');
      const decision = String(req.body?.decision || '');
      if (!paymentId || !['Paid', 'Failed Payment'].includes(decision)) {
        throw httpError(400, 'A payment and valid decision are required.');
      }
      const paymentRef = db.collection('payments').doc(paymentId);
      const notificationRef = db.collection('notifications').doc();
      const reviewedAt = new Date();
      await db.runTransaction(async transaction => {
        const [roleSnapshot, paymentSnapshot] = await transaction.getAll(roleRef(db, 'manager'), paymentRef);
        if (!hasRole(roleSnapshot, uid)) throw httpError(403, 'Only the current Manager can verify deposits.');
        if (!paymentSnapshot.exists || paymentSnapshot.data().status !== 'Pending Confirmation') {
          throw httpError(409, 'This payment is no longer awaiting confirmation.');
        }
        const payment = paymentSnapshot.data();
        const rawDetails = Array.isArray(payment.coveredDueDetails) && payment.coveredDueDetails.length
          ? payment.coveredDueDetails
          : [payment];
        const feeYears = Array.from(new Set(rawDetails.map(detail => Number(detail.year) || Number(payment.year))
          .filter(year => Number.isInteger(year) && year >= 2022 && year <= 2100)));
        const feeScheduleSnapshots = feeYears.length
          ? await transaction.getAll(...feeYears.map(year => db.collection('deposit_fee_schedules').doc(String(year))))
          : [];
        const feeSchedules = new Map(feeScheduleSnapshots
          .filter(snapshot => snapshot.exists)
          .map(snapshot => [Number(snapshot.id), snapshot.data() || {}]));
        const details = finalizedDetails(payment, reviewedAt, decision, feeSchedules);
        const paidAt = decision === 'Paid' ? reviewedAt : null;
        const fee = details.reduce((sum, detail) => sum + detail.fee, 0);
        const fine = details.reduce((sum, detail) => sum + detail.fine, 0);
        transaction.update(paymentRef, {
          status: decision,
          fee,
          fine,
          total: fee + fine,
          paidAt,
          coveredDueDetails: details,
          reviewedAt: FieldValue.serverTimestamp(),
          reviewedBy: String(user.email || '').trim().toLowerCase(),
          rejectionReason: decision === 'Failed Payment' ? note : ''
        });

        details.forEach(detail => {
          const periodId = `${payment.profileUid}_${detail.year}_${detail.month}_${detail.dateRange}`;
          const common = {
            profileEmail: payment.profileEmail,
            profileName: payment.profileName,
            year: detail.year,
            month: detail.month,
            dateRange: detail.dateRange,
            status: decision,
            paymentId,
            fee: detail.fee,
            fine: detail.fine,
            total: detail.fee + detail.fine,
            paidAt,
            daysLate: detail.daysLate,
            star: detail.star,
            transactionId: payment.transactionId || '',
            dueDate: `${detail.year}-${String(detail.month).padStart(2, '0')}-${String(detail.dateRange === '16-end' ? new Date(detail.year, detail.month, 0).getDate() : 15).padStart(2, '0')}`
          };
          transaction.set(db.collection('deposit_periods').doc(periodId), common, { merge: true });
          transaction.set(db.collection('deposit_period_details').doc(periodId), {
            ...common,
            userId: payment.profileUid,
            updatedAt: FieldValue.serverTimestamp()
          }, { merge: true });
        });
        const periodText = details.map(detail => {
          const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
          return `${monthNames[Math.max(0, detail.month - 1)]} ${detail.year} (${detail.dateRange})`;
        }).join(', ');
        transaction.set(notificationRef, {
          to: String(payment.profileEmail || '').trim().toLowerCase(),
          subject: decision === 'Paid' ? 'Deposit payment confirmed' : 'Deposit payment rejected',
          title: decision === 'Paid' ? 'আপনার deposit payment সফল হয়েছে' : 'Deposit payment rejected',
          message: decision === 'Paid'
            ? `আপনার ${periodText} period-এর ৳${(fee + fine).toLocaleString('en-BD')} payment সফলভাবে confirm হয়েছে।${note ? ` Note: ${note}` : ''}`
            : `Manager could not confirm your ৳${Number(payment.total || 0).toLocaleString('en-BD')} payment.${note ? ` Reason: ${note}` : ''}`,
          type: decision === 'Paid' ? 'payment_paid' : 'payment_failed',
          paymentId,
          periodText: decision === 'Paid' ? periodText : '',
          read: false,
          createdAt: FieldValue.serverTimestamp()
        });
      });
      return res.status(200).json({ ok: true, message: decision === 'Paid' ? 'Payment confirmed.' : 'Payment rejected.' });
    }

    if (action === 'getManagerContact') {
      const snapshot = await roleRef(db, 'manager').get();
      const holderUid = snapshot.exists ? String(snapshot.data().holder?.uid || '') : '';
      let email = ADMIN_EMAIL;
      if (holderUid) {
        const holder = await services.auth.getUser(holderUid);
        email = String(holder.email || '').trim().toLowerCase() || ADMIN_EMAIL;
      }
      return res.status(200).json({ ok: true, email });
    }

    if (action === 'getCeoContact') {
      const snapshot = await roleRef(db, 'ceo').get();
      const holderUid = snapshot.exists ? String(snapshot.data().holder?.uid || '') : '';
      let email = ADMIN_EMAIL;
      if (holderUid) {
        const holder = await services.auth.getUser(holderUid);
        email = String(holder.email || '').trim().toLowerCase() || ADMIN_EMAIL;
      }
      return res.status(200).json({ ok: true, email });
    }

    throw httpError(400, 'Unknown approval action.');
  } catch (error) {
    const status = Number(error.status) || 500;
    if (status >= 500) console.error('Company approval API failed:', error);
    res.status(status).json({
      error: status >= 500 ? 'Approval service is temporarily unavailable.' : error.message
    });
  }
};
