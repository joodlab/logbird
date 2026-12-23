package com.example.bookings;

import java.time.LocalDate;
import java.util.UUID;

/** The door code is left out on purpose: no response needs it. */
public record Booking(UUID id, String room, LocalDate night, String status, int version) {}
