/*
 Copyright (C) 2017, 2019, 2022, 2024 - 2026 3NSoft Inc.
 
 This program is free software: you can redistribute it and/or modify it under
 the terms of the GNU General Public License as published by the Free Software
 Foundation, either version 3 of the License, or (at your option) any later
 version.
 
 This program is distributed in the hope that it will be useful, but
 WITHOUT ANY WARRANTY; without even the implied warranty of
 MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 See the GNU General Public License for more details.
 
 You should have received a copy of the GNU General Public License along with
 this program. If not, see <http://www.gnu.org/licenses/>.
*/

import { MailRecipient } from '../../../lib-common/service-clients/asmail/recipient';
import { merge, Observable, Subject, from } from 'rxjs';
import { MsgMeta, msgRecievedCompletely } from '../../../lib-common/service-api/asmail/retrieval';
import { LogError } from '../../../lib-common/log-to-file';
import { mergeMap, share, tap } from 'rxjs/operators';
import { ConnectException } from '../../../lib-common/exceptions/http';
import { ConnectionStatus } from '../../../lib-common/service-clients/request-utils';
import { PingRequestEvent, startPeriodicPing } from '../../../lib-common/ipc/event-src-ping';
import { ByteSource, ObjSource } from 'xsp-files';
import { base64 } from '../../../lib-common/buffer-utils';
import { SubscribingClient } from '../../../lib-common/ipc/generic-ipc';
import { RestartableProc } from '../../../lib-common/utils-for-observables';

type IncomingMessage = web3n.asmail.IncomingMessage;
type InboxException = web3n.asmail.InboxException;
type InboxEventType = web3n.asmail.InboxEventType;
type Observer<T> = web3n.Observer<T>;
type MsgEvent = msgRecievedCompletely.Event;
type MsgInfo = web3n.asmail.MsgInfo;

export interface InboxConnectionStatus extends ConnectionStatus {
	service: 'inbox';
}

const BUFFER_MILLIS_FOR_LISTING = 2*60*1000;

/**
 * Instance of this class handles event subscription from UI side. It observes
 * inbox server events, handles them, and generates respective events for UI
 * side.
 * 
 * Event stream should hide complexity of going offline, may be sleeping and
 * waking. Consumer should see messages coming, and internally this needs to
 * be opportunistically connected, as long as there are subscribers to messages.
 * Hence, this should do restarts to server around wakeup events.
 */
export class InboxEvents {

	private readonly newMsgs = new Subject<IncomingMessage>();
	private readonly newMsg$ = this.newMsgs.asObservable().pipe(share());
	private readonly connectionEvents = new Subject<InboxConnectionStatus>();
	readonly connectionEvent$ = this.connectionEvents.asObservable().pipe(share());
	private readonly proc: RestartableProc;
	private disconnectedAt: number|undefined = undefined;
	private lastPingTS: number|undefined = undefined;

	constructor(
		private readonly msgReceiver: MailRecipient,
		private readonly getMsg: (
			msgId: string, meta: MsgMeta|undefined, mainObj: ObjSource|undefined
		) => Promise<IncomingMessage>,
		private readonly listNewMsgs: (fromTS: number) => Promise<MsgInfo[]>,
		private readonly rmMsg: (msgId: string) => Promise<void>,
		private readonly pingPeriodSecs: number,
		private readonly pingRequestTimeoutSecs: number,
		private readonly logError: LogError
	) {
		this.proc = new RestartableProc(this.pingPeriodSecs, this.makeAllProcs.bind(this));
		Object.seal(this);
	}

	private makeAllProcs(): Observable<unknown> {
		return from(this.msgReceiver.openEventSource()
			.catch((exc: ConnectException) => {
				const signalState = this.makeConnectionSignalingFn(exc.url!);
				signalState({ type: 'disconnected', error: exc });
				throw exc;
			})
		)
		.pipe(
			mergeMap(({ client, url }) => {
				const pingProc = this.makePingProc(client, url);
				const msgEventsProc = this.makeMsgEventAbsorbing(client);
				// list messages as a side effect of starting, or at point of starting.
				this.listMsgsFromDisconnectedPeriod();
				return merge(pingProc, msgEventsProc);
			})
		);
	}

	private makeConnectionSignalingFn(url: string): (
		(params: Pick<InboxConnectionStatus, 'type'|'pingDuration'|'error'|'lastPingTS'>) => void
	) {
		return params => {
			const event: InboxConnectionStatus = { service: 'inbox', url, ...params };
			switch (params.type) {
				case 'connected':
				case 'ping':
					this.msgReceiver.connectedState.setState();
					this.lastPingTS = Date.now();
					break;
				case 'disconnected':
					this.msgReceiver.connectedState.clearState();
					event.lastPingTS = this.lastPingTS;
					if (!this.disconnectedAt) {
						this.disconnectedAt = this.lastPingTS;
					}
					break;
			}
			this.connectionEvents.next(event);
		};
	}

	private makePingProc(client: SubscribingClient, url: string): Observable<PingRequestEvent> {
		const signalState = this.makeConnectionSignalingFn(url);
		signalState({ type: 'connected' });
		return new Observable<PingRequestEvent>(
			obs => {
				const stopPing = startPeriodicPing(
					client, this.pingPeriodSecs*1000, this.pingRequestTimeoutSecs*1000, obs
				);
				return () => {
					stopPing();
					signalState({ type: 'disconnected' });
					client.close();
				}
			}
		).pipe(
			tap({
				next: ev => {
					signalState({ type: 'ping', pingDuration: ev.pingDurationMillis });
				},
				complete: () => {
					signalState({ type: 'disconnected' });
					client.close();
				},
				error: err => {
					signalState({ type: 'disconnected', error: err });
					client.close();
				}
			})
		);
	}

	private makeMsgEventAbsorbing(client: SubscribingClient): Observable<MsgEvent> {
		const channel = msgRecievedCompletely.EVENT_NAME;
		return new Observable<MsgEvent>(obs => client.subscribe(channel, obs))
		.pipe(
			mergeMap(async ev => {
				const msg = await this.getMessage(ev.msgId, ev.meta, ev.mainObjB64);
				if (msg) {
					this.newMsgs.next(msg);
				}
				return ev;
			}, 5)
		);
	}

	async whenConnected(): Promise<void> {
		return this.msgReceiver.connectedState.whenStateIsSet();
	}

	isConnected(): boolean {
		return this.msgReceiver.connectedState.isSet();
	}

	private getMessage(
		msgId: string, meta: MsgMeta|undefined, mainObjB64: MsgEvent['mainObjB64']
	): Promise<IncomingMessage|undefined> {
		const mainObj = (mainObjB64 ? toObjSource(mainObjB64) : undefined);
		return this.getMsg(msgId, meta, mainObj).catch(async (exc: InboxException|ConnectException) => {
			if ((exc.type === 'connect') || (exc.type === 'inbox')) {
				return undefined;
			}
			await this.logError(exc, `Cannot get message ${msgId}`);
		});
	}

	subscribe<T>(event: InboxEventType, observer: Observer<T>): () => void {
		if (event === 'message') {
			const subscription = (this.newMsg$ as Observable<any>).subscribe(observer);
			return () => subscription.unsubscribe();
		} else {
			throw new Error(`Event type ${event} is unknown to inbox`);
		}
	}

	close(): void {
		this.proc.stop();
		this.newMsgs.complete();
	}

	suspendNetworkActivity(): void {
		this.proc.stop();
	}

	resumeNetworkActivity(): void {
		this.proc.start();
	}

	private async listMsgsFromDisconnectedPeriod(): Promise<void> {
		if (!this.disconnectedAt) {
			return;
		}
		try {
			const fromTS = this.disconnectedAt - BUFFER_MILLIS_FOR_LISTING;
			const msgInfos = (await this.listNewMsgs(fromTS))
			.sort((a, b) => (a.deliveryTS - b.deliveryTS));
			for (const info of msgInfos) {
				const msg = await this.getMessage(info.msgId, undefined, undefined);
				if (msg) {
					this.newMsgs.next(msg);
					this.disconnectedAt = msg.deliveryTS;
				}
			}
			this.disconnectedAt = undefined;
		} catch (err) {
			if ((err as ConnectException).type !== 'connect') {
				await this.logError(err, `Error while retrieving messages, from disconnected period`);
			}
		}
	}

}
Object.freeze(InboxEvents.prototype);
Object.freeze(InboxEvents);


function toObjSource({ h, s }: NonNullable<MsgEvent['mainObjB64']>): ObjSource {
	const hBytes = base64.open(h);
	const segBytes = base64.open(s);
	return {
		version: 1,
		readHeader: async () => hBytes,
		segSrc: arrayAsByteSource(segBytes)
	};
}

function arrayAsByteSource(bytes: Uint8Array): ByteSource {
	let arrOfs = 0;

	const src: ByteSource = {
		getPosition: async () => arrOfs,

		getSize: async () => ({
			isEndless: false,
			size: bytes.length
		}),

		readAt: async (pos, len) => {
			await src.seek(pos);
			return await src.readNext(len);
		},

		readNext: async len => {
			let end: number;
			if ((len === undefined) || (len === null)) {
				end = bytes.length
			} else if ((len < 1) || !Number.isInteger(len)) {
				throw RangeError(`if length is given, it should be a non-negative integer`);
			} else {
				end = Math.min(bytes.length, arrOfs + len);
			}
			const chunk = bytes.subarray(arrOfs, end);
			arrOfs = end;
			return chunk;
		},

		seek: async ofs => {
			if (ofs < 0) {
				arrOfs = 0;
			} else if (ofs > bytes.length) {
				arrOfs = bytes.length
			} else {
				arrOfs = ofs;
			}
		}

	};

	return src;
}


Object.freeze(exports);