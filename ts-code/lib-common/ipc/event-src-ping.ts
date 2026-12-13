/*
 Copyright (C) 2026 3NSoft Inc.
 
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

import { makeRuntimeException } from "../exceptions/runtime";
import { sleep } from "../processes/sleep";
import { RequestingClient } from "./generic-ipc";

export interface PingRequestEvent {
	pingDurationMillis: number;
}

type EventSourceConnectException = web3n.EventSourceConnectException;

export function startPeriodicPing(
	client: RequestingClient, periodMillis: number, pingTimeoutMillis: number, obs: web3n.Observer<PingRequestEvent>
): (() => void) {

	if (periodMillis < 2*pingTimeoutMillis) {
		throw TypeError(`Ping request timeout should less than a half of process period.`);
	}

	async function ping() {
		try {
			const start = Date.now();
			let pingReceived = false;
			await Promise.race([
				client.pingServiceSide().then(() => {
					pingReceived = true;
				}),
				sleep(pingTimeoutMillis).then(() => {
					if (!pingReceived) {
						throw makeRuntimeException<EventSourceConnectException>('connect', {}, { timeout: true });
					}
				})
			]);
			if (pingReceived) {
				const pingDurationMillis = Date.now() - start;
				obs.next?.({ pingDurationMillis });
				if (scheduled) {
					scheduled = setTimeout(ping, periodMillis);
				}
			}
		} catch (err) {
			obs.error?.(err);
			scheduled = undefined;
		}
	}

	let scheduled: ReturnType<typeof setTimeout>|undefined = setTimeout(ping, periodMillis);

	return () => {
		if (!scheduled) {
			return;
		}
		obs.complete?.();
		clearTimeout(scheduled);
		scheduled = undefined;
	};
}


Object.freeze(exports);