export type Stay = {
  id: string;
  title: string;
  location: string;
  price: number;
  guests: number;
  rating: number;
  type: string;
};

export const stays: Stay[] = [
  {
    id: "1",
    title: "Тихий берег",
    location: "Сортавала, Карелия",
    price: 12500,
    guests: 4,
    rating: 4.97,
    type: "У воды",
  },
  {
    id: "2",
    title: "Северный склон",
    location: "Архыз, Кавказ",
    price: 15900,
    guests: 6,
    rating: 4.92,
    type: "В горах",
  },
  {
    id: "3",
    title: "Сосны",
    location: "Приозерск, Ленобласть",
    price: 7900,
    guests: 2,
    rating: 4.98,
    type: "В лесу",
  },
  {
    id: "4",
    title: "Белый мыс",
    location: "Сочи, Краснодарский край",
    price: 18900,
    guests: 8,
    rating: 4.95,
    type: "У моря",
  },
  {
    id: "5",
    title: "Лесной приют",
    location: "Истра, Подмосковье",
    price: 9800,
    guests: 4,
    rating: 4.96,
    type: "В лесу",
  },
  {
    id: "6",
    title: "Панорама",
    location: "Манжерок, Алтай",
    price: 14200,
    guests: 6,
    rating: 4.89,
    type: "В горах",
  },
  {
    id: "7",
    title: "Дом у воды",
    location: "Лахденпохья, Карелия",
    price: 5900,
    guests: 2,
    rating: 4.94,
    type: "У воды",
  },
  {
    id: "8",
    title: "Тёплый свет",
    location: "Красная Поляна, Сочи",
    price: 11900,
    guests: 4,
    rating: 4.91,
    type: "В горах",
  },
];
