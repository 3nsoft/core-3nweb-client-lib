/*
 Copyright (C) 2017, 2019, 2025 - 2026 3NSoft Inc.
 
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

import * as WebSocket from 'ws';
import type { IncomingMessage, OutgoingHttpHeaders } from 'http';
import { SESSION_ID_HEADER, Reply, OpenServiceEventsSource } from '../lib-common/service-clients/request-utils';
import { defer, Deferred } from '../lib-common/processes/deferred';
import { makeConnectionException } from '../lib-common/exceptions/http';
import { globalAgent, Agent } from 'https';
import { type Envelope, type RawDuplex } from '../lib-common/ipc/generic-ipc';
import { makeRuntimeException } from '../lib-common/exceptions/runtime';
import { Subject } from 'rxjs';

export interface WSException extends web3n.RuntimeException {
	type: 'websocket',
	socketSlow?: true,
	socketClosed?: true
}

export function makeWSException(params: Partial<WSException>, flags?: Partial<WSException>): WSException {
	return makeRuntimeException('websocket', params, flags ?? {});
}

export function makeServiceEventsSourceFromNode(
	getAgent?: () => Agent|undefined, timeout = 10000
): OpenServiceEventsSource {
	return async function openServiceEventsSrcFromNode(req) {
		const { url, sessionId } = req;
		const rep = await openSocketFromNode(url!, sessionId!, timeout, getAgent);
		if (rep.status !== 200) {
			return rep as any;
		}
		return {
			status: rep.status,
			comm: makeJsonCommPoint(rep.data)
		};
	}
}

const MAX_TXT_BUFFER = 64*1024;

/**
 * This creates a json communication point on a given web socket.
 * Point may have many listeners, allowing for single parsing of incoming
 * messages.
 * @param ws 
 */
function makeJsonCommPoint(ws: WebSocket): RawDuplex<Envelope> {
	
	let sinkForEnvelopesFromWS: Subject<Envelope>|undefined = new Subject<Envelope>();
	function closeEnvelopesFromWS(err?: any) {
		if (!sinkForEnvelopesFromWS) {
			return;
		}
		if (err) {
			sinkForEnvelopesFromWS.error(err);
		} else {
			sinkForEnvelopesFromWS.complete();
		}
		sinkForEnvelopesFromWS = undefined;
	}

	ws.on('message', data => {
		if (!sinkForEnvelopesFromWS) { return; }
		try {
			const env: Envelope = JSON.parse((data as Buffer).toString('utf8'));
			sinkForEnvelopesFromWS.next(env);
		} catch (err) {
			closeEnvelopesFromWS(err);
			ws.close();
		}
	});

	ws.on('close', (code, reason) => {
		if (code === 1000) {
			closeEnvelopesFromWS();
		} else {
			closeEnvelopesFromWS(makeWSException({
				socketClosed: true,
				cause: { code, reason }
			}));
		}
	});

	ws.on('error', (err?: any): void => {
		closeEnvelopesFromWS(makeWSException({ cause: err }));
		ws.close();
	});

	ws.on('ping', () => {
		ws.pong();
	});

	const comm: RawDuplex<Envelope> = {
		subscribe: obs => {
			if (!sinkForEnvelopesFromWS) {
				throw Error(`WebSocket has already been closed`);
			}
			const sub = sinkForEnvelopesFromWS.subscribe(obs);
			return () => {
				sub.unsubscribe();
				closeEnvelopesFromWS();
				ws.close();
			}
		},
		postMessage(env: Envelope): void {
			if ((ws as any).bufferedAmount > MAX_TXT_BUFFER) {
				throw makeWSException({ socketSlow: true });
			}
			ws.send(JSON.stringify(env));
		}
	};

	return comm;
}

function openSocketFromNode(
	url: string, sessionId: string, timeout: number, getAgent: (() => Agent|undefined)|undefined
): Promise<Reply<WebSocket>> {
	ensureWebSocketUrlOK(url);
	const headers: OutgoingHttpHeaders = {};
	headers[SESSION_ID_HEADER] = sessionId;
	const ws = new WebSocket(url, { headers, agent: getAgent?.() ?? globalAgent, handshakeTimeout: timeout });
	let opening: Deferred<Reply<WebSocket>>|undefined = defer<Reply<WebSocket>>();
	const initOnError = (err: any) => {
		opening?.reject(makeConnectionException(url, undefined, `WebSocket connection error: ${err.message}`));
		opening = undefined;
	};
	const onNonOkReply = (req, res: IncomingMessage) => {
		const errReply: Reply<WebSocket> = {
			url,
			method: 'GET',
			status: res.statusCode!,
			data: (undefined as any)
		};
		opening?.resolve(errReply);
		opening = undefined;
	};
	ws.on('error', initOnError);
	ws.on('unexpected-response', onNonOkReply);
	ws.once('open', () => {
		opening?.resolve({
			url,
			method: 'GET',
			status: 200,
			data: ws
		});
		opening = undefined;
		ws.removeListener('error', initOnError);
		ws.removeListener('unexpected-response', onNonOkReply);
	});
	return opening.promise;
}

function ensureWebSocketUrlOK(href: string): void {
	const url = new URL(href);
	if (url.protocol === 'ws:') {
		if (!url.hostname.endsWith('.onion')) {
			throw new Error(`Url protocol must be wss`);
		}
	}
}


Object.freeze(exports);