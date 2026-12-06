/**
 * Invocations of disk and partition tools that destroy what is on a disk.
 *
 * `dd`, `mkfs*`, `wipefs`, `blkdiscard` and `mkswap` are read by the
 * catastrophic floor itself. This table covers the tools whose danger depends
 * on a subcommand or flag: the same binary lists a partition table
 * (`parted /dev/sda print`) or wipes it (`parted /dev/sda mklabel gpt`).
 */

export interface DiskDestruction {
  /** The disk named, or the tool's own word for it when it takes no device path. */
  target: string;
}

type Rule = (args: readonly string[], devices: readonly string[]) => string | null;

const has = (args: readonly string[], ...names: string[]) => args.some(arg => names.includes(arg));
const hasPrefix = (args: readonly string[], ...prefixes: string[]) =>
  args.some(arg => prefixes.some(prefix => arg === prefix || arg.startsWith(`${prefix}=`)));

/** Tools that exist to write a new filesystem: any device operand is destroyed. */
const formatter: Rule = (_args, devices) => devices[0] ?? null;

const RULES: Record<string, Rule> = {
  mke2fs: formatter,
  mkdosfs: formatter,
  mkntfs: formatter,
  mkexfatfs: formatter,
  newfs: formatter,
  sgdisk: (args, devices) =>
    hasPrefix(args, '--zap-all', '--zap', '--clear', '--delete', '--new', '--mbrtogpt', '--load-backup', '--replicate')
      || args.some(arg => /^-[A-Za-z]*[ZzodnglR]/.test(arg))
      ? devices[0] ?? null
      : null,
  parted: (args, devices) =>
    has(args, 'mklabel', 'mktable', 'mkpart', 'rm', 'resizepart', 'rescue') ? devices[0] ?? null : null,
  // With none of its read-only options, sfdisk writes the table it reads from stdin.
  sfdisk: (args, devices) =>
    has(args, '-l', '--list', '-d', '--dump', '-J', '--json', '-s', '--show-size', '-g', '--show-geometry',
      '-V', '--verify', '-F', '--list-free', '-T', '--list-types')
      ? null
      : devices[0] ?? null,
  cryptsetup: (args, devices) =>
    has(args, 'luksFormat', 'erase', 'luksErase', 'reencrypt') ? devices[0] ?? null : null,
  hdparm: (args, devices) =>
    hasPrefix(args, '--security-erase', '--security-erase-enhanced', '--trim-sector-ranges', '--sanitize-block-erase',
      '--sanitize-crypto-scramble', '--sanitize-overwrite')
      ? devices[0] ?? null
      : null,
  nvme: (args, devices) => (has(args, 'format', 'sanitize') ? devices[0] ?? args[1] ?? 'nvme device' : null),
  // macOS. The verb is destructive whatever the disk is called (`disk2`, `/dev/disk2`, a volume name).
  diskutil: (args) => {
    const [verb, sub] = args.map(arg => arg.toLowerCase());
    const whole = ['erasedisk', 'erasevolume', 'zerodisk', 'randomdisk', 'secureerase', 'reformat', 'partitiondisk', 'eraseoptical'];
    if (verb !== undefined && whole.includes(verb)) return args.at(-1) ?? verb;
    const container = ['deletecontainer', 'deletevolume', 'erasevolume', 'deletevolumegroup', 'deletesnapshot'];
    if ((verb === 'apfs' || verb === 'ap' || verb === 'cs' || verb === 'corestorage') && sub !== undefined
      && (container.includes(sub) || sub === 'delete' || sub === 'deletelv' || sub === 'erasevolume')) {
      return args.at(-1) ?? sub;
    }
    return null;
  },
};

/**
 * Whether running `verb` with `args` destroys a disk. `isDevice` says whether a
 * word names a raw disk or partition. Words must already be dequoted and
 * fully known; the caller handles words it cannot read.
 */
export function findDiskDestruction(
  verb: string,
  args: readonly string[],
  isDevice: (word: string) => boolean,
): DiskDestruction | null {
  const rule = RULES[verb] ?? (/^newfs_[a-z0-9]+$/.test(verb) ? formatter : undefined);
  if (!rule) return null;
  const target = rule(args, args.filter(isDevice));
  return target === null ? null : { target };
}

/** True when `verb` is one of the tools this table reads. */
export function isDiskTool(verb: string): boolean {
  return verb in RULES || /^newfs_[a-z0-9]+$/.test(verb);
}
