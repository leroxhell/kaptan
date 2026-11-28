use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use std::fmt;

#[derive(Default)]
pub struct Budget {
    nodes: usize,
    bytes: usize,
}
impl Budget {
    fn charge<E: de::Error>(&mut self, bytes: usize) -> Result<(), E> {
        self.nodes += 1;
        self.bytes += bytes;
        if self.nodes > 100_000 || self.bytes > 8 * 1024 * 1024 {
            Err(E::custom("Превышен лимит раскрытия YAML"))
        } else {
            Ok(())
        }
    }
}
pub struct Seed<'a> {
    pub budget: &'a mut Budget,
    pub depth: usize,
}
impl<'de> DeserializeSeed<'de> for Seed<'_> {
    type Value = Value;
    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        if self.depth > 64 {
            return Err(de::Error::custom("Превышен лимит вложенности YAML"));
        }
        self.budget.charge::<D::Error>(0)?;
        deserializer.deserialize_any(self)
    }
}
impl<'de> Visitor<'de> for Seed<'_> {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("bounded JSON-compatible YAML")
    }
    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Value, E> {
        Ok(Value::Bool(v))
    }
    fn visit_i64<E: de::Error>(self, v: i64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
        Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("Бесконечное или нечисловое значение в YAML"))
    }
    fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_none<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_str<E: de::Error>(self, v: &str) -> Result<Value, E> {
        self.budget.charge::<E>(v.len())?;
        Ok(Value::String(v.into()))
    }
    fn visit_string<E: de::Error>(self, v: String) -> Result<Value, E> {
        self.budget.charge::<E>(v.len())?;
        Ok(Value::String(v))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut out = Vec::new();
        while let Some(value) = seq.next_element_seed(Seed {
            budget: self.budget,
            depth: self.depth + 1,
        })? {
            out.push(value);
        }
        Ok(Value::Array(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut out = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            self.budget.charge::<A::Error>(key.len())?;
            if out.contains_key(&key) {
                return Err(de::Error::custom("Повторяющийся ключ YAML"));
            }
            let value = map.next_value_seed(Seed {
                budget: self.budget,
                depth: self.depth + 1,
            })?;
            out.insert(key, value);
        }
        Ok(Value::Object(out))
    }
}

pub fn document<'de>(
    document: serde_yaml::Deserializer<'de>,
    budget: &mut Budget,
) -> Result<Value, serde_yaml::Error> {
    Seed { budget, depth: 0 }.deserialize(document)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aliases_stop_before_large_allocations() {
        let mut input = "a: &a [x,x,x,x,x,x,x,x,x,x]\n".to_string();
        for (prev, next) in [
            ('a', 'b'),
            ('b', 'c'),
            ('c', 'd'),
            ('d', 'e'),
            ('e', 'f'),
            ('f', 'g'),
            ('g', 'h'),
        ] {
            input.push_str(&format!(
                "{next}: &{next} [{}]\n",
                vec![format!("*{prev}"); 10].join(",")
            ));
        }
        let mut budget = Budget::default();
        assert!(document(
            serde_yaml::Deserializer::from_str(&input).next().unwrap(),
            &mut budget
        )
        .is_err());
        assert!(budget.nodes <= 100_001);
    }
}
