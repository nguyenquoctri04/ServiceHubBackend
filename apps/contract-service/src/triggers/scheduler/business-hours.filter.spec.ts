import { BusinessHoursFilter } from './business-hours.filter';

describe('BusinessHoursFilter', () => {
  describe('getVietnamTimeParts', () => {
    it('should correctly convert UTC timestamp to Vietnam ICT (UTC+7)', () => {
      // 2026-11-13 01:00:00 UTC -> 2026-11-13 08:00:00 ICT
      const utcDate = new Date(Date.UTC(2026, 10, 13, 1, 0, 0));
      const parts = BusinessHoursFilter.getVietnamTimeParts(utcDate);

      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(10); // November (0-indexed)
      expect(parts.day).toBe(13);
      expect(parts.hour).toBe(8);
      expect(parts.minute).toBe(0);
    });

    it('should handle date boundary crossing', () => {
      // 2026-11-13 22:00:00 UTC -> 2026-11-14 05:00:00 ICT
      const utcDate = new Date(Date.UTC(2026, 10, 13, 22, 0, 0));
      const parts = BusinessHoursFilter.getVietnamTimeParts(utcDate);

      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(10);
      expect(parts.day).toBe(14);
      expect(parts.hour).toBe(5);
    });
  });

  describe('isWithinBusinessHours', () => {
    it('should return true for 08:00 ICT', () => {
      // 01:00 UTC = 08:00 ICT
      const d = new Date(Date.UTC(2026, 10, 13, 1, 0, 0));
      expect(BusinessHoursFilter.isWithinBusinessHours(d)).toBe(true);
    });

    it('should return true for 17:59 ICT', () => {
      // 10:59 UTC = 17:59 ICT
      const d = new Date(Date.UTC(2026, 10, 13, 10, 59, 0));
      expect(BusinessHoursFilter.isWithinBusinessHours(d)).toBe(true);
    });

    it('should return false for 18:00 ICT (evening cut-off)', () => {
      // 11:00 UTC = 18:00 ICT
      const d = new Date(Date.UTC(2026, 10, 13, 11, 0, 0));
      expect(BusinessHoursFilter.isWithinBusinessHours(d)).toBe(false);
    });

    it('should return false for 23:00 ICT (night)', () => {
      // 16:00 UTC = 23:00 ICT
      const d = new Date(Date.UTC(2026, 10, 13, 16, 0, 0));
      expect(BusinessHoursFilter.isWithinBusinessHours(d)).toBe(false);
    });

    it('should return false for 07:59 ICT (early morning before 8am)', () => {
      // 00:59 UTC = 07:59 ICT
      const d = new Date(Date.UTC(2026, 10, 13, 0, 59, 59));
      expect(BusinessHoursFilter.isWithinBusinessHours(d)).toBe(false);
    });
  });

  describe('getNextBusinessHourSlot', () => {
    it('should defer after-hours event (e.g. 21:00 ICT) to next day 08:00 ICT + jitter', () => {
      // 2026-11-13 14:00 UTC = 2026-11-13 21:00 ICT
      const nightDate = new Date(Date.UTC(2026, 10, 13, 14, 0, 0));
      const nextSlot = BusinessHoursFilter.getNextBusinessHourSlot(nightDate, 10, 10); // fixed 10m jitter

      const parts = BusinessHoursFilter.getVietnamTimeParts(nextSlot);
      expect(parts.day).toBe(14); // Next day
      expect(parts.hour).toBe(8);
      expect(parts.minute).toBe(10); // 08:00 + 10m jitter
    });

    it('should advance early morning event (e.g. 05:00 ICT) to today 08:00 ICT + jitter', () => {
      // 2026-11-13 22:00 UTC = 2026-11-14 05:00 ICT
      const earlyMorning = new Date(Date.UTC(2026, 10, 13, 22, 0, 0));
      const nextSlot = BusinessHoursFilter.getNextBusinessHourSlot(earlyMorning, 15, 15);

      const parts = BusinessHoursFilter.getVietnamTimeParts(nextSlot);
      expect(parts.day).toBe(14); // Same ICT day
      expect(parts.hour).toBe(8);
      expect(parts.minute).toBe(15); // 08:00 + 15m jitter
    });
  });

  describe('scheduleExecutionTime', () => {
    it('should not alter time if bypassBusinessHours is true even if at night', () => {
      const nightTime = new Date(Date.UTC(2026, 10, 13, 16, 0, 0)); // 23:00 ICT
      const scheduled = BusinessHoursFilter.scheduleExecutionTime(nightTime, true);
      expect(scheduled.getTime()).toBe(nightTime.getTime());
    });

    it('should not alter time if within business hours', () => {
      const dayTime = new Date(Date.UTC(2026, 10, 13, 5, 0, 0)); // 12:00 ICT
      const scheduled = BusinessHoursFilter.scheduleExecutionTime(dayTime, false);
      expect(scheduled.getTime()).toBe(dayTime.getTime());
    });

    it('should postpone to next 08:00 window if outside business hours', () => {
      const nightTime = new Date(Date.UTC(2026, 10, 13, 16, 0, 0)); // 23:00 ICT
      const scheduled = BusinessHoursFilter.scheduleExecutionTime(nightTime, false, 5, 10);
      expect(BusinessHoursFilter.isWithinBusinessHours(scheduled)).toBe(true);
    });
  });
});

