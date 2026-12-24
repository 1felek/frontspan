import { inventory } from "./inventory";

export default function InventoryPage() {
  const reorderCount = inventory.filter(({ onHand, reorderAt }) => onHand <= reorderAt).length;

  return (
    <main>
      <header>
        <p className="brand">North Quay Supply · Warehouse operations</p>
        <h1>Inventory catalog</h1>
        <p>Review packing supplies before planning the next dispatch.</p>
      </header>
      <section aria-labelledby="stock-heading">
        <h2 id="stock-heading">Packing supplies</h2>
        <p>
          {reorderCount} of {inventory.length} items at or below the reorder point
        </p>
        <ul className="inventory">
          {inventory.map(({ sku, name, pack, onHand, reorderAt }) => (
            <li key={sku}>
              <p className="sku">{sku}</p>
              <h3>{name}</h3>
              <p>{pack}</p>
              <p>
                {onHand} packs on hand · Reorder at {reorderAt}
              </p>
              <strong>
                {onHand === 0 ? "Out of stock" : onHand <= reorderAt ? "Reorder" : "In stock"}
              </strong>
            </li>
          ))}
        </ul>
      </section>
      <footer>Synthetic inventory for demonstration only.</footer>
    </main>
  );
}
