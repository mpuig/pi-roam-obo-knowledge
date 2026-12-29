export function localDay(now: number, timezone: string) {
	return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(now);
}
function shift(day: string, n: number) {
	return new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
}
// Scan civil minutes in UTC order so overlaps select the first instant and gaps advance to the first real minute.
export function civil(day: string, time: string, timezone: string) {
	if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || !timezone || /^[+-]/.test(time))
		throw Error("Use HH:mm and an IANA zone");
	const fmt = new Intl.DateTimeFormat("sv-SE", {
		timeZone: timezone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	const anchor = Date.parse(`${day}T${time}Z`);
	for (let ms = anchor - 15 * 3600000; ms <= anchor + 36 * 3600000; ms += 60000)
		if (fmt.format(ms) >= `${day} ${time}`) return ms;
	throw Error("Invalid local time");
}
export function slots(now: number, time: string, zone: string) {
	const day = localDay(now, zone);
	const today = civil(day, time, zone);
	return today <= now
		? { latest: today, next: civil(shift(day, 1), time, zone) }
		: { latest: civil(shift(day, -1), time, zone), next: today };
}
