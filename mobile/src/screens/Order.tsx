// Order: status, lines, total, the webhook-confirmed paid amount and the tracking line.
// paidCents is filled by the payment webhook, which can arrive a moment after
// this screen opened: re-fetch until paidCents >= totalCents (every 500 ms, at
// most 20 times).
import { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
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
  goHome,
}: {
  api: Api;
  id: string;
  onUnauthorized: () => void;
  goHome: () => void;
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
    <View style={styles.screen}>
      <Text style={styles.h1}>Order</Text>
      {order !== null ? (
        <>
          <Text testID="order-status-text">Status: {order.status}</Text>
          {order.lines.map((line) => (
            <Text key={line.productId} testID={`order-line-${line.productId}`}>{line.productId} x {line.qty}: {formatCents(line.lineCents)}</Text>
          ))}
          <Text testID="order-total-text">Total {formatCents(order.totalCents)}</Text>
          <Text testID="order-paid-text">Paid {formatCents(order.paidCents)}</Text>
          <Text testID="order-tracking-text">{trackingText(order)}</Text>
        </>
      ) : missing ? (
        <Text>Order not found.</Text>
      ) : (
        <Text>Loading...</Text>
      )}
      <TouchableOpacity testID="continue-shopping-link" style={styles.link} onPress={goHome}>
        <Text style={styles.linkText}>Continue shopping</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 16, gap: 8 },
  h1: { fontSize: 24, fontWeight: 'bold', marginVertical: 8 },
  link: { alignSelf: 'flex-start', padding: 4 },
  linkText: { color: '#005' },
});
