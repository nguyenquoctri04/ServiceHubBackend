export const RESERVED_CONTRACT_STATUSES = new Set<string>([
  'DRAFT',
  'PENDING_PAYMENT',
  'PENDING_SIGNATURE',
  'WAIT',
]);

export type RoomRentalState =
  | 'OCCUPIED'
  | 'RESERVED'
  | 'MAINTENANCE'
  | 'INACTIVE'
  | 'VACANT';

export interface ClassifiedRoom {
  room: any;
  roomId: string;
  roomNumber: string;
  propertyId?: string;
  hierarchyActive: boolean;
  isActiveInfrastructure: boolean;
  rentalState: RoomRentalState;
  activeContract?: any;
  reservedContract?: any;
}

export interface RoomOccupancyBreakdown {
  totalRooms: number;
  occupiedRooms: number;
  reservedRooms: number;
  vacantRooms: number;
  maintenanceRooms: number;
  inactiveRooms: number;
  unavailableRooms: number;
  occupancyRate: number;
  vacantRoomNumbers: string[];
  reservedRoomNumbers: string[];
  occupiedRoomNumbers: string[];
  maintenanceRoomNumbers: string[];
  inactiveRoomNumbers: string[];
  classifiedRooms: ClassifiedRoom[];
}

const RESERVED_PRIORITY: Record<string, number> = {
  PENDING_PAYMENT: 4,
  PENDING_SIGNATURE: 3,
  WAIT: 2,
  DRAFT: 1,
};

/**
 * Checks whether room parent hierarchy (floor -> block -> property) is ACTIVE.
 * Missing hierarchy levels default to ACTIVE to preserve compatibility with partial fixtures.
 */
export function isRoomHierarchyActive(room: any): boolean {
  const floorStatus = room?.floor?.status ?? 'ACTIVE';
  const blockStatus = room?.floor?.block?.status ?? 'ACTIVE';
  const propertyStatus =
    room?.floor?.block?.property?.status ??
    room?.roomType?.property?.status ??
    room?.property?.status ??
    'ACTIVE';

  return (
    floorStatus === 'ACTIVE' &&
    blockStatus === 'ACTIVE' &&
    propertyStatus === 'ACTIVE'
  );
}

/**
 * Extracts owning propertyId from a room object across supported catalog shapes.
 */
export function getRoomPropertyId(room: any): string | undefined {
  return (
    room?.propertyId ||
    room?.floor?.block?.property?.id ||
    room?.floor?.block?.propertyId ||
    room?.roomType?.propertyId ||
    room?.roomType?.property?.id ||
    room?.property?.id
  );
}

/**
 * Classifies rooms using the synchronized Dashboard / Property Map / Contract Finalization rules:
 * - OCCUPIED: has an ACTIVE contract
 * - RESERVED: has no ACTIVE contract, but has DRAFT | PENDING_PAYMENT | PENDING_SIGNATURE | WAIT
 * - VACANT: room.status === 'ACTIVE' && hierarchyActive && no active/reserved contract
 * - MAINTENANCE / INACTIVE: blocked infrastructure (never counted as vacant)
 */
export function classifyProviderRooms(
  rooms: any[],
  contracts: any[],
  options?: { propertyId?: string },
): RoomOccupancyBreakdown {
  const scopedRooms = (Array.isArray(rooms) ? rooms : []).filter((room) => {
    if (!options?.propertyId) return true;
    return getRoomPropertyId(room) === options.propertyId;
  });

  const activeByRoomId = new Map<string, any>();
  const reservedCandidatesByRoomId = new Map<string, any[]>();

  const scopedRoomIds = scopedRooms.map((r) => String(r?.id || '')).filter(Boolean);
  const singleRoomFallbackId = scopedRoomIds.length === 1 ? scopedRoomIds[0] : undefined;

  for (const contract of Array.isArray(contracts) ? contracts : []) {
    const roomId = contract?.roomId || singleRoomFallbackId;
    if (!roomId) continue;

    const contractStatus = contract?.status || 'ACTIVE';
    if (contractStatus === 'ACTIVE') {
      if (!activeByRoomId.has(roomId)) {
        activeByRoomId.set(roomId, contract);
      }
    } else if (RESERVED_CONTRACT_STATUSES.has(contractStatus)) {
      const list = reservedCandidatesByRoomId.get(roomId) || [];
      list.push(contract);
      reservedCandidatesByRoomId.set(roomId, list);
    }
  }

  let occupiedRooms = 0;
  let reservedRooms = 0;
  let vacantRooms = 0;
  let maintenanceRooms = 0;
  let inactiveRooms = 0;

  const vacantRoomNumbers: string[] = [];
  const reservedRoomNumbers: string[] = [];
  const occupiedRoomNumbers: string[] = [];
  const maintenanceRoomNumbers: string[] = [];
  const inactiveRoomNumbers: string[] = [];
  const classifiedRooms: ClassifiedRoom[] = [];

  for (const room of scopedRooms) {
    const roomId = String(room?.id || '');
    const roomNumber = String(room?.roomNumber || room?.name || room?.code || '');
    const hierarchyActive = isRoomHierarchyActive(room);
    const techStatus = String(room?.status || 'ACTIVE').toUpperCase();
    const isActiveInfrastructure =
      techStatus !== 'INACTIVE' &&
      techStatus !== 'MAINTENANCE' &&
      hierarchyActive;

    const activeContract = roomId ? activeByRoomId.get(roomId) : undefined;
    const reservedContract = !activeContract && roomId
      ? (reservedCandidatesByRoomId.get(roomId) || []).sort(
          (a, b) => (RESERVED_PRIORITY[b.status] || 0) - (RESERVED_PRIORITY[a.status] || 0),
        )[0]
      : undefined;

    let rentalState: RoomRentalState;
    if (activeContract) {
      rentalState = 'OCCUPIED';
      occupiedRooms += 1;
      if (roomNumber) occupiedRoomNumbers.push(roomNumber);
    } else if (reservedContract) {
      rentalState = 'RESERVED';
      reservedRooms += 1;
      if (roomNumber) reservedRoomNumbers.push(roomNumber);
    } else if (techStatus === 'MAINTENANCE') {
      rentalState = 'MAINTENANCE';
      maintenanceRooms += 1;
      if (roomNumber) maintenanceRoomNumbers.push(roomNumber);
    } else if (!isActiveInfrastructure) {
      rentalState = 'INACTIVE';
      inactiveRooms += 1;
      if (roomNumber) inactiveRoomNumbers.push(roomNumber);
    } else {
      rentalState = 'VACANT';
      vacantRooms += 1;
      if (roomNumber) vacantRoomNumbers.push(roomNumber);
    }

    classifiedRooms.push({
      room,
      roomId,
      roomNumber,
      propertyId: getRoomPropertyId(room),
      hierarchyActive,
      isActiveInfrastructure,
      rentalState,
      activeContract,
      reservedContract,
    });
  }

  const totalRooms = scopedRooms.length;
  const unavailableRooms = maintenanceRooms + inactiveRooms;
  const occupancyRate =
    totalRooms > 0 ? Number(((occupiedRooms / totalRooms) * 100).toFixed(1)) : 0;

  return {
    totalRooms,
    occupiedRooms,
    reservedRooms,
    vacantRooms,
    maintenanceRooms,
    inactiveRooms,
    unavailableRooms,
    occupancyRate,
    vacantRoomNumbers,
    reservedRoomNumbers,
    occupiedRoomNumbers,
    maintenanceRoomNumbers,
    inactiveRoomNumbers,
    classifiedRooms,
  };
}

/**
 * Mirrors ViolationsService categorization (`findByProvider` / `searchByProvider` / `countByProvider`),
 * handling `isAutoGenerated`, explicit targetType, and `BOTH` rules via `customerId` / `reportedBy`.
 */
export function classifyViolationDirection(
  violation: any,
  actorId?: string,
): boolean {
  if (typeof violation?.isCustomerViolation === 'boolean') {
    return violation.isCustomerViolation;
  }
  if (
    violation?.reportView === 'REPORTED_BY_ME' ||
    violation?.reportView === 'REPORTED_AGAINST_ME'
  ) {
    return violation.reportView === 'REPORTED_BY_ME';
  }

  const targetType = violation?.violationRule?.targetType;
  if (violation?.isAutoGenerated) {
    return targetType !== 'PROVIDER';
  }
  if (targetType === 'CUSTOMER') {
    return true;
  }
  if (targetType === 'PROVIDER') {
    return false;
  }

  const customerId = violation?.contract?.customerId || violation?.customerId;
  if (customerId && violation?.reportedBy === customerId) {
    return false;
  }
  if (actorId && violation?.reportedBy) {
    return violation.reportedBy === actorId;
  }
  if (targetType === 'BOTH') {
    return false;
  }
  return true;
}
