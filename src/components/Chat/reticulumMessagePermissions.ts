type ReticulumMessagePermissionInput = {
  isOfficialGroupWelcome: boolean;
  message?: {
    reticulumChat?: unknown;
    sender?: unknown;
  } | null;
  myAddress: string;
};

export function canEditOwnReticulumMessage({
  isOfficialGroupWelcome,
  message,
  myAddress,
}: ReticulumMessagePermissionInput): boolean {
  // A message still sealed for its key can't be edited: its text isn't here.
  return (
    message?.sender === myAddress &&
    !isOfficialGroupWelcome &&
    message?.reticulumChat === true &&
    !(message as { reticulumPayloadPending?: unknown }).reticulumPayloadPending
  );
}
