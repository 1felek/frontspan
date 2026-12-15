type InventoryItem = {
  sku: string;
  name: string;
  pack: string;
  onHand: number;
  reorderAt: number;
};

export const inventory: readonly InventoryItem[] = [
  { sku: "NQS-101", name: "Kraft mailer", pack: "Bundle of 25", onHand: 18, reorderAt: 6 },
  { sku: "NQS-204", name: "Packing tape", pack: "Case of 12 rolls", onHand: 4, reorderAt: 4 },
  { sku: "NQS-307", name: "Paper void fill", pack: "Carton of 6 rolls", onHand: 0, reorderAt: 3 },
];
