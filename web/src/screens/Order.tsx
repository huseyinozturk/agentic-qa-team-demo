// Order: status, lines, total and the webhook-confirmed paid amount.
// paidCents is filled by the payment webhook, which can arrive a moment after
// this page loaded: re-fetch until paidCents >= totalCents (every 500 ms, at
// most 20 times), so a browser test never sees a half-updated order.
import { useEffect, useState } from 'react';
import type { Api, Order } from '../api.ts';
import { ApiError } from '../api.ts';
import { formatCents } from '../format.ts';

const POLL_MS = 500;
const MAX_POLLS = 20;

// The tracking status in words: "in transit", not "in_transit".
const statusWords: Record<string, string> = { created: 'created', in_transit: 'in transit', delivered: 'delivered', lost: 'lost' };
const trackingText = (o: Order): string => {
  if (!o.shipment) return 'Tracking: not available';
  const words = statusWords[o.shipment.status] ?? o.shipment.status;
  return `Tracking: ${o.shipment.trackingCode} (${words})`;
};

export default function Order({
  api,
  id,
  onUnauthorized,
}: {
  api: Api;
  id: string;
  onUnauthorized: () => void;
}) {
  const [order, setOrder] = useState<Order | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let live = true;
    let polls = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const fetchOrder = async () => {
      try {
        const o = await api.getOrder(id);
        if (!live) return;
        setOrder(o);
        if (o.paidCents < o.totalCents && polls < MAX_POLLS) {
          polls += 1;
          timers.push(setTimeout(fetchOrder, POLL_MS));
        }
      } catch (e) {
        if (!live) return;
        if (e instanceof ApiError && e.status === 401) return onUnauthorized();
        setMissing(true);
      }
    };

    fetchOrder();
    return () => {
      live = false;
      timers.forEach((t) => clearTimeout(t));
    };
  }, [api, id]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section>
      <h1>Order</h1>
      {order !== null ? (
        <>
          <p data-testid="order-status-text">Status: {order.status}</p>
          {order.lines.map((line) => (
            <p key={line.productId} data-testid={`order-line-${line.productId}`}>{line.productId} x {line.qty}: {formatCents(line.lineCents)}</p>
          ))}
          <p data-testid="order-total-text">Total {formatCents(order.totalCents)}</p>
          <p data-testid="order-paid-text">Paid {formatCents(order.paidCents)}</p>
          <p data-testid="order-tracking-text">{trackingText(order)}</p>
        </>
      ) : missing ? (
        <p>Order not found.</p>
      ) : (
        <p>Loading...</p>
      )}
      <p>
        <a data-testid="continue-shopping-link" href="#/">Continue shopping</a>
      </p>
    </section>
  );
}
