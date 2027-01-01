export interface OrderItem {
  sku: string;
  quantity: number;
  unitPrice: number;
}

export interface Order {
  id: number;
  customerId: string;
  total: number;
  paymentId: string;
}
