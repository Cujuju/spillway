const KIB = 1024;
const MIB = KIB * KIB;
const GIB = MIB * KIB;

/** A stored size in its unit: KiB below a mebibyte, so small stores never read as 0 MiB or 0 GiB. */
export const byteUnits = (bytes: number): [value: number, unit: string] =>
  bytes < MIB ? [bytes / KIB, 'KiB'] : bytes < GIB ? [bytes / MIB, 'MiB'] : [bytes / GIB, 'GiB'];
