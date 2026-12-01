export type SeatNumber = 1 | 2;

export type MessageKind = 'text' | 'voice' | 'image';

export interface ReplyPreview {
  id: string;
  senderName: string;
  kind: MessageKind;
  preview: string;
}

export interface EncryptedMessageRecord {
  id: string;
  seat: SeatNumber;
  kind: MessageKind;
  iv: string;
  ciphertext: string;
  createdAt: number;
}

export interface DecryptedTextMessage {
  id: string;
  seat: SeatNumber;
  kind: 'text';
  senderName: string;
  text: string;
  replyTo?: ReplyPreview;
  createdAt: number;
  decryptionError?: boolean;
  pending?: boolean;
}

export interface DecryptedVoiceMessage {
  id: string;
  seat: SeatNumber;
  kind: 'voice';
  senderName: string;
  mimeType: string;
  durationMs: number;
  peaks: number[];
  audioBytes: Uint8Array;
  replyTo?: ReplyPreview;
  createdAt: number;
  decryptionError?: boolean;
  pending?: boolean;
}

export interface DecryptedImageMessage {
  id: string;
  seat: SeatNumber;
  kind: 'image';
  senderName: string;
  mimeType: string;
  width: number;
  height: number;
  caption: string;
  mediaId?: string;
  mediaIv?: string;
  thumbBytes?: Uint8Array;
  imageBytes?: Uint8Array;
  replyTo?: ReplyPreview;
  createdAt: number;
  decryptionError?: boolean;
  pending?: boolean;
}

export type DecryptedMessage =
  | DecryptedTextMessage
  | DecryptedVoiceMessage
  | DecryptedImageMessage;

export interface SeatRecord {
  seat: SeatNumber;
  claimed: boolean;
  online: boolean;
  labelIv: string | null;
  labelCiphertext: string | null;
  updatedAt: number;
}

export interface CanaryRecord {
  iv: string;
  ciphertext: string;
}

export interface RoomMetaResponse {
  exists: boolean;
  roomId: string;
  roomSalt: string;
  seat1Claimed: boolean;
  seat2Claimed: boolean;
  /** True when visiting /c/:roomId/:memberId and the memberId matches Seat 1 or Seat 2 */
  knownSeat?: SeatNumber;
  /** True when visiting /r/:roomId as a guest after both seats are already claimed */
  roomFull?: boolean;
}

export interface CreateRoomResponse {
  roomId: string;
  memberId: string;
  token: string;
  seat: SeatNumber;
  roomSalt: string;
  seats: SeatRecord[];
}

export interface UnlockRoomResponse {
  roomId: string;
  memberId: string;
  token: string;
  seat: SeatNumber;
  roomSalt: string;
  wrappedKeyIv: string | null;
  wrappedKeyCiphertext: string | null;
  canary: CanaryRecord | null;
  seats: SeatRecord[];
  messages: EncryptedMessageRecord[];
}
