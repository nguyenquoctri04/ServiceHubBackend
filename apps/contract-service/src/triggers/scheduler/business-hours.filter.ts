/**
 * Business Hours Filter for Vietnam timezone (Asia/Ho_Chi_Minh, UTC+7).
 * Standardizes time-dependent triggers and automated notification delivery.
 * 
 * Rules:
 * - Allowed automated contact window: 08:00:00 to 17:59:59 (ICT, UTC+7).
 * - Anti-disturbance guard: Prevents sending notifications between 18:00 and 07:59.
 * - Anti-thundering-herd: Adds jitter (e.g. 5-30 minutes) when deferring to next window.
 */

export interface BusinessHoursConfig {
  startHour: number; // default: 8 (08:00)
  endHour: number;   // default: 18 (18:00)
  timeZone: string;  // default: 'Asia/Ho_Chi_Minh'
}

export const DEFAULT_BUSINESS_HOURS_CONFIG: BusinessHoursConfig = {
  startHour: 8,
  endHour: 18,
  timeZone: 'Asia/Ho_Chi_Minh',
};

export class BusinessHoursFilter {
  /**
   * Converts a given Date to Vietnam local time parts (year, month, day, hour, minute, second).
   * Vietnam has fixed UTC+7 with no daylight saving time.
   */
  static getVietnamTimeParts(date: Date = new Date()): {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
  } {
    // Add 7 hours to UTC
    const utcMs = date.getTime();
    const vnMs = utcMs + 7 * 60 * 60 * 1000;
    const vnDate = new Date(vnMs);

    return {
      year: vnDate.getUTCFullYear(),
      month: vnDate.getUTCMonth(),
      day: vnDate.getUTCDate(),
      hour: vnDate.getUTCHours(),
      minute: vnDate.getUTCMinutes(),
      second: vnDate.getUTCSeconds(),
    };
  }

  /**
   * Checks whether the given date is within business hours (08:00 <= hour < 18:00).
   */
  static isWithinBusinessHours(
    date: Date = new Date(),
    config: BusinessHoursConfig = DEFAULT_BUSINESS_HOURS_CONFIG,
  ): boolean {
    const { hour } = this.getVietnamTimeParts(date);
    return hour >= config.startHour && hour < config.endHour;
  }

  /**
   * Calculates the next available business hour slot starting at 08:00 (ICT)
   * with random jitter applied to prevent thundering herd spikes.
   *
   * @param fromDate The reference time (defaults to now)
   * @param jitterMinutesMin Minimum jitter in minutes (default: 5)
   * @param jitterMinutesMax Maximum jitter in minutes (default: 25)
   */
  static getNextBusinessHourSlot(
    fromDate: Date = new Date(),
    jitterMinutesMin: number = 5,
    jitterMinutesMax: number = 25,
    config: BusinessHoursConfig = DEFAULT_BUSINESS_HOURS_CONFIG,
  ): Date {
    const parts = this.getVietnamTimeParts(fromDate);
    const { year, month, day, hour } = parts;

    // Calculate jitter in milliseconds
    const jitterMin = Math.min(jitterMinutesMin, jitterMinutesMax);
    const jitterMax = Math.max(jitterMinutesMin, jitterMinutesMax);
    const jitterMinutes = Math.floor(Math.random() * (jitterMax - jitterMin + 1)) + jitterMin;
    const jitterMs = jitterMinutes * 60 * 1000;

    let targetYear = year;
    let targetMonth = month;
    let targetDay = day;

    if (hour >= config.endHour) {
      // Past 18:00: schedule for tomorrow morning 08:00 ICT
      targetDay += 1;
    } else if (hour < config.startHour) {
      // Before 08:00: schedule for today morning 08:00 ICT
      // Keep same targetDay
    } else {
      // Currently within business hours: schedule after jitter from now
      return new Date(fromDate.getTime() + jitterMs);
    }

    // Construct UTC timestamp corresponding to 08:00 ICT on target day
    // 08:00 ICT is 01:00 UTC
    const targetUtcMs = Date.UTC(targetYear, targetMonth, targetDay, config.startHour - 7, 0, 0, 0);
    return new Date(targetUtcMs + jitterMs);
  }

  /**
   * Adjusts execution time based on business hours policy.
   * If bypassBusinessHours is true, returns plannedTime unchanged or with slight jitter.
   * If false and plannedTime falls outside 08:00-18:00, defers to next 08:00 window.
   */
  static scheduleExecutionTime(
    plannedTime: Date = new Date(),
    bypassBusinessHours: boolean = false,
    jitterMinutesMin: number = 5,
    jitterMinutesMax: number = 25,
  ): Date {
    if (bypassBusinessHours) {
      return plannedTime;
    }

    if (this.isWithinBusinessHours(plannedTime)) {
      return plannedTime;
    }

    return this.getNextBusinessHourSlot(plannedTime, jitterMinutesMin, jitterMinutesMax);
  }
}

