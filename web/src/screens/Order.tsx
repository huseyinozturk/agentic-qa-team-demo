// Order: status, total and the webhook-confirmed paid amount.
import { useEffect, useState } from 'react';
import type { Api, Order } from '../api.ts';
import { ApiError } from '../api.ts';
import { formatCents } from '../format.ts';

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
    api
      .getOrder(id)
      .then((o) => {
        if (live) setOrder(o);
      })
      .catch((e) => {
        if (!live) return;
        if (e instanceof ApiError && e.status === 401) return onUnauthorized();
        setMissing(true);
      });
    return () => {
      live = false;
    };
  }, [api, id]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section>
      <h1>Order</h1>
      {order !== null ? (
        <>
          <p data-testid="order-status-text">Status: {order.status}</p>
          <p data-testid="order-total-text">Total {formatCents(order.totalCents)}</p>
          <p data-testid="order-paid-text">Paid {formatCents(order.paidCents)}</p>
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
