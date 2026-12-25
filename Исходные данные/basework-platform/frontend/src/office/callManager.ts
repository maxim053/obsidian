// Голосовые звонки 1:1 на WebRTC для встроенного Офиса BaseWork.

import { Tone, hangupBeep } from './tones';

export type OfficeStatus = 'online' | 'busy' | 'offline';

export type OfficeUser = {
  id: string;
  login: string;
  name: string;
  title: string;
  role: 'admin' | 'user';
  status: OfficeStatus;
  canCall?: boolean;
};

export type CallPhase = 'mic' | 'ringing' | 'incoming' | 'connecting' | 'active' | 'reconnecting';

export type CallState = {
  id: string;
  peer: Pick<OfficeUser, 'id' | 'name' | 'title'>;
  direction: 'in' | 'out';
  phase: CallPhase;
  muted: boolean;
  startedAt: number | null;
};

export type NoticeKind = 'info' | 'ok' | 'error';

type SignalData =
  | { kind: 'description'; description: RTCSessionDescriptionInit }
  | { kind: 'candidate'; candidate: RTCIceCandidateInit };

type CallManagerOptions = {
  send: (msg: Record<string, unknown>) => void;
  fetchIce: () => Promise<RTCIceServer[]>;
  getAudioEl: () => HTMLAudioElement | null;
  onChange: (state: CallState | null) => void;
  onNotice: (text: string, kind: NoticeKind) => void;
  onIncoming: (from: Pick<OfficeUser, 'id' | 'name' | 'title'>) => void;
};

const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  video: false,
};

function micErrorText(err: unknown): string {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Нет доступа к микрофону. Разрешите его в настройках браузера для BaseWork.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Микрофон не найден. Подключите микрофон или гарнитуру.';
    case 'NotReadableError':
      return 'Микрофон занят другим приложением.';
    default:
      return 'Не удалось включить микрофон.';
  }
}

export class CallManager {
  private readonly send: CallManagerOptions['send'];
  private readonly fetchIce: CallManagerOptions['fetchIce'];
  private readonly getAudioEl: CallManagerOptions['getAudioEl'];
  private readonly onChange: CallManagerOptions['onChange'];
  private readonly onNotice: CallManagerOptions['onNotice'];
  private readonly onIncoming: CallManagerOptions['onIncoming'];

  private state: CallState | null = null;
  private pc: RTCPeerConnection | null = null;
  private stream: MediaStream | null = null;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private signalQueue: Promise<void> = Promise.resolve();
  private readonly ringback = new Tone('ringback');
  private readonly ringtone = new Tone('ringtone');

  constructor(opts: CallManagerOptions) {
    this.send = opts.send;
    this.fetchIce = opts.fetchIce;
    this.getAudioEl = opts.getAudioEl;
    this.onChange = opts.onChange;
    this.onNotice = opts.onNotice;
    this.onIncoming = opts.onIncoming;
  }

  get busy(): boolean {
    return Boolean(this.state);
  }

  private changed() {
    this.onChange(this.state ? { ...this.state } : null);
  }

  private isCurrent(id: string): boolean {
    return Boolean(this.state && this.state.id === id);
  }

  async startCall(peer: Pick<OfficeUser, 'id' | 'name' | 'title'>) {
    if (this.state) return;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      this.onNotice('Браузер не поддерживает доступ к микрофону (требуется HTTPS).', 'error');
      return;
    }
    const id = crypto.randomUUID();
    this.state = { id, peer, direction: 'out', phase: 'mic', muted: false, startedAt: null };
    this.changed();

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
    } catch (err) {
      if (this.isCurrent(id)) this.cleanup();
      this.onNotice(micErrorText(err), 'error');
      return;
    }
    if (!this.isCurrent(id)) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = stream;
    this.state.phase = 'ringing';
    this.changed();
    this.send({ type: 'call:invite', callId: id, to: peer.id });
    this.ringback.start();
  }

  async accept() {
    if (!this.state || this.state.phase !== 'incoming') return;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      this.decline();
      this.onNotice('Браузер не поддерживает доступ к микрофону (требуется HTTPS).', 'error');
      return;
    }
    const { id } = this.state;
    this.ringtone.stop();
    this.state.phase = 'mic';
    this.changed();

    try {
      this.stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
    } catch (err) {
      if (this.isCurrent(id)) {
        this.send({ type: 'call:reject', callId: id });
        this.cleanup();
      }
      this.onNotice(micErrorText(err), 'error');
      return;
    }
    if (!this.isCurrent(id)) {
      this.stopStream();
      return;
    }
    try {
      if (!(await this.createPeer(id))) return;
    } catch {
      if (this.isCurrent(id)) {
        this.send({ type: 'call:reject', callId: id });
        this.cleanup();
      }
      this.onNotice('Не удалось подготовить голосовое соединение.', 'error');
      return;
    }
    this.state.phase = 'connecting';
    this.changed();
    this.send({ type: 'call:accept', callId: id });
  }

  decline() {
    if (!this.state || this.state.phase !== 'incoming') return;
    this.send({ type: 'call:reject', callId: this.state.id });
    this.cleanup();
  }

  hangup() {
    if (!this.state) return;
    const { id, phase, direction } = this.state;
    if (phase === 'incoming') {
      this.decline();
      return;
    }
    const sent = !(direction === 'out' && phase === 'mic');
    if (sent) this.send({ type: 'call:hangup', callId: id });
    const wasTalking = phase === 'active' || phase === 'reconnecting';
    this.cleanup();
    if (wasTalking) hangupBeep();
  }

  toggleMute() {
    if (!this.state || !this.stream) return;
    const muted = !this.state.muted;
    this.stream.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
    this.state.muted = muted;
    this.changed();
  }

  connectionLost() {
    if (!this.state) return;
    this.cleanup();
    this.onNotice('Потеряно соединение с Офисом, звонок завершён.', 'error');
  }

  handle(msg: Record<string, unknown>) {
    const type = String(msg.type || '');
    const callId = String(msg.callId || '');
    switch (type) {
      case 'call:incoming': {
        if (this.state || !msg.from || typeof msg.from !== 'object') return;
        const from = msg.from as Pick<OfficeUser, 'id' | 'name' | 'title'>;
        this.state = {
          id: callId,
          peer: from,
          direction: 'in',
          phase: 'incoming',
          muted: false,
          startedAt: null,
        };
        this.ringtone.start();
        this.changed();
        this.onIncoming(from);
        return;
      }
      case 'call:accepted': {
        if (!this.isCurrent(callId) || !this.state || this.state.direction !== 'out') return;
        this.ringback.stop();
        this.state.phase = 'connecting';
        this.changed();
        void this.startOffer(callId);
        return;
      }
      case 'call:taken': {
        if (!this.isCurrent(callId)) return;
        this.cleanup();
        this.onNotice('Звонок принят в другой вкладке.', 'info');
        return;
      }
      case 'call:ended': {
        if (!this.isCurrent(callId)) return;
        this.ended(String(msg.reason || ''));
        return;
      }
      case 'rtc:signal': {
        if (!this.isCurrent(callId)) return;
        const data = msg.data as SignalData;
        this.signalQueue = this.signalQueue
          .then(() => this.handleSignal(callId, data))
          .catch(() => {});
        return;
      }
      default:
        return;
    }
  }

  private ended(reason: string) {
    if (!this.state) return;
    const { peer, direction, phase } = this.state;
    const name = peer.name;
    const wasTalking = phase === 'active' || phase === 'reconnecting' || phase === 'connecting';
    this.cleanup();
    if (wasTalking) hangupBeep();

    const out = direction === 'out';
    const texts: Record<string, string | null> = {
      rejected: out ? `${name} отклонил(а) звонок.` : null,
      busy: `${name} сейчас в другом звонке.`,
      offline: out ? `${name} не в сети.` : null,
      'no-answer': out ? `${name} не отвечает.` : `Пропущенный звонок от ${name}.`,
      cancelled: out ? null : `Пропущенный звонок от ${name}.`,
      hangup: `Звонок с ${name} завершён.`,
      disconnected: `Связь с ${name} потеряна.`,
      'self-busy': 'Вы уже в звонке в другой вкладке.',
      denied: 'У вас нет прав на совершение звонков.',
      invalid: 'Не удалось позвонить.',
    };
    const text = texts[reason];
    if (text) {
      this.onNotice(text, reason === 'hangup' ? 'info' : 'error');
    }
  }

  private async createPeer(callId: string): Promise<RTCPeerConnection | null> {
    const iceServers = await this.fetchIce();
    if (!this.isCurrent(callId) || !this.stream) return null;
    const pc = new RTCPeerConnection({ iceServers });
    this.pc = pc;
    this.pendingCandidates = [];

    for (const track of this.stream.getTracks()) pc.addTrack(track, this.stream);

    pc.onicecandidate = (e) => {
      if (e.candidate && this.state) {
        this.signal({ kind: 'candidate', candidate: e.candidate.toJSON() });
      }
    };

    pc.ontrack = (e) => {
      const audioEl = this.getAudioEl();
      if (!audioEl) return;
      const [remote] = e.streams;
      audioEl.srcObject = remote || new MediaStream([e.track]);
      void audioEl.play().catch(() => {});
    };

    pc.onconnectionstatechange = () => {
      if (!this.state || this.pc !== pc) return;
      switch (pc.connectionState) {
        case 'connected':
          if (!this.state.startedAt) this.state.startedAt = Date.now();
          this.state.phase = 'active';
          this.changed();
          break;
        case 'disconnected':
          if (this.state.phase === 'active') {
            this.state.phase = 'reconnecting';
            this.changed();
          }
          break;
        case 'failed':
          this.onNotice('Не удалось установить голосовое соединение. Возможно, сеть блокирует звонки (нужен TURN).', 'error');
          this.hangup();
          break;
        default:
          break;
      }
    };
    return pc;
  }

  private async startOffer(callId: string) {
    try {
      const pc = await this.createPeer(callId);
      if (!pc) return;
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (pc.localDescription) {
        this.signal({ kind: 'description', description: pc.localDescription.toJSON() });
      }
    } catch {
      if (this.isCurrent(callId)) {
        this.onNotice('Не удалось установить соединение.', 'error');
        this.hangup();
      }
    }
  }

  private async handleSignal(callId: string, data: SignalData) {
    const pc = this.pc;
    if (!pc || !data || !this.isCurrent(callId)) return;

    if (data.kind === 'description') {
      await pc.setRemoteDescription(data.description);
      for (const c of this.pendingCandidates.splice(0)) {
        await pc.addIceCandidate(c).catch(() => {});
      }
      if (data.description.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (pc.localDescription) {
          this.signal({ kind: 'description', description: pc.localDescription.toJSON() });
        }
      }
    } else if (data.kind === 'candidate') {
      if (!pc.remoteDescription) this.pendingCandidates.push(data.candidate);
      else await pc.addIceCandidate(data.candidate).catch(() => {});
    }
  }

  private signal(data: SignalData) {
    if (!this.state) return;
    this.send({ type: 'rtc:signal', callId: this.state.id, data });
  }

  private stopStream() {
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  cleanup() {
    this.ringback.stop();
    this.ringtone.stop();
    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
    }
    this.pc = null;
    this.pendingCandidates = [];
    this.stopStream();
    const audioEl = this.getAudioEl();
    if (audioEl) audioEl.srcObject = null;
    this.state = null;
    this.changed();
  }
}
