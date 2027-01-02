(function () {
  function amount(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  }

  function starCount(value) {
    if (typeof value === 'number') return amount(value);
    const text = String(value || '').trim();
    if (!text || /^(cross|x|none|no)$/i.test(text)) return 0;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? amount(parsed) : 0;
  }

  function roundPoint(value) {
    return Math.round((value + Number.EPSILON) * 10) / 10;
  }

  function calculate(records, rewardPoints = 0) {
    const paidRecords = records.filter(record => String(record.status || '').toLowerCase() === 'paid');
    const scoreRecords = paidRecords.map(record => Number(record.year) === 2026
      ? { ...record, fine: 0, star: 0 }
      : record);
    const contributionAmount = paidRecords.reduce((sum, record) => sum + amount(record.fee), 0);
    const fineAmount = scoreRecords.reduce((sum, record) => sum + amount(record.fine), 0);
    const stars = scoreRecords.reduce((sum, record) => sum + starCount(record.star), 0);
    const contributionPoints = roundPoint(contributionAmount * 0.05);
    const finePoints = roundPoint(fineAmount * 0.5);
    const starPoints = roundPoint(stars * 2);
    const dailyRewardPoints = roundPoint(amount(rewardPoints));

    return {
      contributionAmount,
      contributionPoints,
      fineAmount,
      finePoints,
      stars,
      starPoints,
      dailyRewardPoints,
      totalPoints: roundPoint(contributionPoints - finePoints + starPoints + dailyRewardPoints),
      countedPeriods: paidRecords.length
    };
  }

  window.SbrymsRatingScore = Object.freeze({ calculate });
})();
