export const commonZones = {
  'Asia/Shanghai': '北京 / 上海', 'Asia/Hong_Kong': '香港', 'Asia/Taipei': '台北',
  'Asia/Tokyo': '东京', 'Asia/Singapore': '新加坡', 'Asia/Seoul': '首尔',
  'America/Los_Angeles': '洛杉矶', 'America/New_York': '纽约', 'America/Chicago': '芝加哥',
  'America/Vancouver': '温哥华', 'America/Toronto': '多伦多',
  'Europe/London': '伦敦', 'Europe/Paris': '巴黎', 'Australia/Sydney': '悉尼', UTC: '协调世界时',
};

export function zoneLabel(zone) {
  return commonZones[zone] ? commonZones[zone] + ' (' + zone + ')' : zone;
}

export function clock(zone) {
  const options = {year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit',
    minute:'2-digit', second:'2-digit', hourCycle:'h23'};
  try { return new Intl.DateTimeFormat('sv-SE', {...options, timeZone:zone}); }
  catch { return new Intl.DateTimeFormat('sv-SE', {...options, timeZone:'UTC'}); }
}

// Find the first real minute reaching the chosen hour, even on a DST transition.
export function studyBounds(now, zone, hour) {
  const format = clock(zone);
  const date = Date.parse(format.format(now).slice(0,10));
  function boundary(day) {
    const target = new Date(day + hour * 3600000).toISOString().slice(0,13).replace('T',' ');
    let lo = day / 60000 - 1440, hi = lo + 4320;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (format.format(mid * 60000).slice(0,13) < target) lo = mid + 1;
      else hi = mid;
    }
    return lo * 60000;
  }
  const today = boundary(date);
  return now < today ? [boundary(date - 86400000), today] : [today, boundary(date + 86400000)];
}
