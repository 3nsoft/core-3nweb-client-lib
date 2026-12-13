/*
 Copyright (C) 2019 - 2020, 2022, 2025 - 2026 3NSoft Inc.
 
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

import { Observable, Subject, Subscription, from, merge } from 'rxjs';
import { StorageOwner } from '../../../lib-common/service-clients/3nstorage/storage-owner';
import { ObjFiles } from './obj-files';
import { Storage } from '../../../lib-common/xsp-fs/common';
import { events } from '../../../lib-common/service-api/3nstorage/owner';
import { mergeMap, filter, share, tap } from 'rxjs/operators';
import { LogError } from '../../../lib-common/log-to-file';
import { ConnectionStatus } from '../../../lib-common/service-clients/request-utils';
import { noop } from '../common/utils';
import { SubscribingClient } from '../../../lib-common/ipc/generic-ipc';
import { RestartableProc } from '../../../lib-common/utils-for-observables';
import { PingRequestEvent, startPeriodicPing } from '../../../lib-common/ipc/event-src-ping';
import { ConnectException } from '../../../lib-common/exceptions/http';

export interface StorageConnectionStatus extends ConnectionStatus {
	service: 'storage';
}


/**
 * Remote events are absorbed into objects' statuses, broadcasting respective
 * events. Someone down the stream can react to these changes from remote.
 */
export class RemoteEvents {

	private readonly connectionEvents = new Subject<StorageConnectionStatus>();
	readonly connectionEvent$ = this.connectionEvents.asObservable().pipe(share());
	private readonly proc: RestartableProc;
	private lastPingTS: number|undefined = undefined;

	constructor(
		private readonly remoteStorage: StorageOwner,
		private readonly files: ObjFiles,
		private readonly broadcastNodeEvent: Storage['broadcastNodeEvent'],
		private readonly pingPeriodSecs: number,
		private readonly pingRequestTimeoutSecs: number,
		private readonly logError: LogError
	) {
		this.proc = new RestartableProc(this.pingPeriodSecs, this.makeAllProcs.bind(this));
		Object.seal(this);
	}

	private makeAllProcs(): Observable<unknown> {
		return from(this.remoteStorage.openEventSource()
			.catch((exc: ConnectException) => {
				const signalState = this.makeConnectionSignalingFn(exc.url!);
				signalState({ type: 'disconnected', error: exc });
				throw exc;
			})
		)
		.pipe(
			mergeMap(({ client, url }) => {
				return merge(
					this.makePingProc(client, url),
					this.absorbObjChange(client),
					this.absorbObjRemoval(client),

					// XXX commenting out these for now, as server hasn't implemented these
					// this.absorbObjVersionArchival(client),
					// this.absorbArchVersionRemoval(client)
				);
			})
		);
	}

	private makeConnectionSignalingFn(url: string): (
		(params: Pick<StorageConnectionStatus, 'type'|'pingDuration'|'error'>) => void 
	) {
		return params => {
			const event: StorageConnectionStatus = { service: 'storage', url, ...params };
			switch (params.type) {
				case 'connected':
				case 'ping':
					this.remoteStorage.connectedState.setState();
					this.lastPingTS = Date.now();
					break;
				case 'disconnected':
					this.remoteStorage.connectedState.clearState();
					event.lastPingTS = this.lastPingTS;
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

	async close(): Promise<void> {
		this.proc.stop();
		this.connectionEvents.complete();
	}

	whenConnected(): Promise<void> {
		return this.remoteStorage.connectedState.whenStateIsSet();
	}

	isConnected(): boolean {
		return this.remoteStorage.connectedState.isSet();
	}

	private absorbObjChange(client: SubscribingClient): Observable<events.objChanged.Event|undefined> {
		return (new Observable<events.objChanged.Event>(
			obs => client.subscribe(events.objChanged.EVENT_NAME, obs)
		))
		.pipe(
			mergeMap(async ev => {
				const { newVer: newRemoteVersion, objId } = ev;
				if (!Number.isInteger(newRemoteVersion) || (newRemoteVersion < 1)) { return; }
				const obj = await this.files.findObj(objId);
				if (!obj) { return; }
				const syncStatus = obj.syncStatus().syncStatus();
				if (!syncStatus.synced?.latest || (syncStatus.synced.latest >= newRemoteVersion)) { return; }
				obj.statusObj().recordRemoteChange(newRemoteVersion).catch(noop);
				this.broadcastNodeEvent(obj.objId, undefined, undefined, {
					type: 'remote-change',
					path: '',
					newRemoteVersion,
					syncStatus: obj.syncStatus().syncStatus()
				});
				return ev;
			}, 1)
		);
	}

	private absorbObjRemoval(client: SubscribingClient): Observable<events.objRemoved.Event|undefined> {
		return (new Observable<events.objRemoved.Event>(
			obs => client.subscribe(events.objRemoved.EVENT_NAME, obs)
		))
		.pipe(
			filter(objRmEvent => !!objRmEvent.objId),
			mergeMap(async ev => {
				const obj = await this.files.findObj(ev.objId);
				if (!obj) { return; }
				obj.statusObj().recordRemoteRemoval().catch(noop);
				this.broadcastNodeEvent(obj.objId, undefined, undefined, {
					type: 'remote-removal',
					path: '',
					syncStatus: obj.syncStatus().syncStatus()
				});
				return ev;
			}, 1)
		);
	}

	private absorbObjVersionArchival(
		client: SubscribingClient
	): Observable<events.objVersionArchived.Event|undefined> {
		return (new Observable<events.objVersionArchived.Event>(
			obs => client.subscribe(events.objVersionArchived.EVENT_NAME, obs)
		))
		.pipe(
			mergeMap(async ev => {
				const { objId, archivedVer } = ev;
				const obj = await this.files.findObj(objId);
				if (!obj) { return; }
				obj.statusObj().recordVersionArchival(archivedVer);
				this.broadcastNodeEvent(obj.objId, undefined, undefined, {
					type: 'remote-version-archival',
					path: '',
					archivedVersion: archivedVer,
					syncStatus: obj.syncStatus().syncStatus()
				});
				return ev;
			}, 1)
		);
	}

	private absorbArchVersionRemoval(
		client: SubscribingClient
	): Observable<events.objArchivedVersionRemoved.Event|undefined> {
		return (new Observable<events.objArchivedVersionRemoved.Event>(
			obs => client.subscribe(events.objArchivedVersionRemoved.EVENT_NAME, obs)
		))
		.pipe(
			mergeMap(async ev => {
				const { objId, archivedVer } = ev;
				const obj = await this.files.findObj(objId);
				if (!obj) { return; }
				obj.statusObj().recordArchVersionRemoval(archivedVer);
				this.broadcastNodeEvent(obj.objId, undefined, undefined, {
					type: 'remote-arch-ver-removal',
					path: '',
					removedArchVer: archivedVer,
					syncStatus: obj.syncStatus().syncStatus()
				});
				return ev;
			}, 1)
		);
	}

	suspendNetworkActivity(): void {
		this.proc.stop();
	}

	resumeNetworkActivity(): void {
		this.proc.start();
	}

}
Object.freeze(RemoteEvents.prototype);
Object.freeze(RemoteEvents);


Object.freeze(exports);